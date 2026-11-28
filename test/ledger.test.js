import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTool } from '../supabase/functions/solo-dnd/core/tools.js';
import { MemoryStore } from '../supabase/functions/solo-dnd/core/store.js';
import { GitHub, syncCampaign } from '../supabase/functions/solo-dnd/core/mirror.js';
import { withDice, startServer, KEY } from './helpers.js';

/** Fake GitHub Git Data API that records commits and enforces fast-forward ref updates. */
function fakeGitHub() {
  let head = 'c0';
  const commits = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const p = u.pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
    assert.match(init.headers.authorization, /^Bearer gh_test$/);
    if (init.method === 'GET' && p.endsWith('/git/ref/heads/main')) return ok({ object: { sha: head } });
    if (init.method === 'GET' && p.includes('/git/commits/')) return ok({ tree: { sha: `tree-of-${p.split('/').pop()}` } });
    if (init.method === 'POST' && p.endsWith('/git/trees')) return ok({ sha: `t${++n}`, files: body.tree });
    if (init.method === 'POST' && p.endsWith('/git/commits')) {
      const sha = `c${++n}`;
      commits.push({ sha, message: body.message, parents: body.parents, tree: body.tree });
      return ok({ sha });
    }
    if (init.method === 'PATCH' && p.endsWith('/git/refs/heads/main')) {
      const c = commits.find((x) => x.sha === body.sha);
      if (body.force !== false || c.parents[0] !== head) return new Response('{"message":"not fast forward"}', { status: 422 });
      head = body.sha;
      return ok({ object: { sha: head } });
    }
    return new Response('{}', { status: 404 });
  };
  const trees = [];
  const wrapped = async (url, init) => {
    if (init.method === 'POST' && url.endsWith('/git/trees')) trees.push(JSON.parse(init.body).tree);
    return fetchImpl(url, init);
  };
  return { github: new GitHub({ token: 'gh_test', fetchImpl: wrapped }), commits, trees, head: () => head };
}

async function setup({ mirror = false } = {}) {
  const store = new MemoryStore();
  const gh = fakeGitHub();
  const ctx = { store, github: gh.github };
  const ok = async (name, args) => {
    const r = await callTool(name, args, ctx);
    assert.ok(r.ok, `${name}: ${r.error}`);
    return r.data;
  };
  const camp = await ok('createCampaign', { name: 'Ledger Test' });
  if (mirror) {
    const c = await store.get(camp.id);
    c.mirror = { repo: 'me/dungeons', branch: 'main', path: 'campaigns/st/live' };
    await store.put(c, c.rev);
  }
  await ok('createCharacter', { campaignId: camp.id, name: 'Elias', class: 'rogue', level: 18, abilityScores: { str: 8, dex: 20, con: 12, int: 12, wis: 10, cha: 20 }, expertise: ['insight'] });
  return { store, ctx, ok, id: camp.id, gh };
}

test('every state change is written to the ledger as it happens, numbered without gaps', async () => {
  const { store, ok, id } = await setup();
  await withDice(15, () => ok('makeCheck', { campaignId: id, kind: 'skill', skill: 'insight', dc: 20, reason: 'read the councillor' }));
  await ok('changeHp', { campaignId: id, type: 'damage', amount: 7, reason: 'disruptor graze' });
  await ok('manageInventory', { campaignId: id, action: 'add', name: 'Orthell data rod' });
  await ok('awardXp', { campaignId: id, amount: 1500, reason: 'convoy located' });
  const r = await ok('recordEvent', { campaignId: id, type: 'deal', resolvedBy: 'player-ruling', summary: 'Orthell council authorises the 1.8bn offer; unsigned', amount: 1800000000, currency: 'SOC', unresolved: true, participants: ['Elias', 'Lysa'] });
  assert.match(r.ledger, /^recorded #\d+$/);

  const { events } = await ok('getLedger', { campaignId: id });
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));
  const types = events.map((e) => e.type);
  assert.deepEqual(types.slice(-5), ['check', 'hp', 'item', 'xp', 'deal']);
  assert.match(events.at(-5).summary, /Elias insight \(wis\) check \(read the councillor\): d20\(15\) \+\d+ = \d+ vs DC 20: success/);
  assert.match(events.at(-4).summary, /takes 7 \(disruptor graze\): HP \d+\/\d+/);
  assert.equal(events.at(-1).data.amount, 1800000000);
  assert.deepEqual(events.at(-1).data.participants, ['Elias', 'Lysa']);

  // A failed action writes nothing.
  const before = (await store.get(id)).lastSeq;
  const bad = await callTool('makeCheck', { campaignId: id, kind: 'skill', skill: 'juggling' }, { store });
  assert.equal(bad.ok, false);
  assert.equal((await store.get(id)).lastSeq, before);

  // Filtering finds what an XP audit needs.
  const xp = await ok('getLedger', { campaignId: id, types: ['xp', 'deal'] });
  assert.equal(xp.count, 2);
});

test('simultaneous actions produce exactly one ledger entry each (retries never duplicate)', async () => {
  const { store, ok, id } = await setup();
  const start = (await store.get(id)).lastSeq;
  await Promise.all(Array.from({ length: 6 }, (_, i) => ok('rollDice', { campaignId: id, expression: '1d20', reason: `roll ${i}` })));
  const { events } = await ok('getLedger', { campaignId: id, afterSeq: start });
  assert.equal(events.length, 6);
  assert.deepEqual(events.map((e) => e.summary.split(':')[0]).sort(), ['roll 0', 'roll 1', 'roll 2', 'roll 3', 'roll 4', 'roll 5']);
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5, 6].map((x) => x + start));
});

test('time only moves through the clock tools, and every change is recorded', async () => {
  const { ok, ctx, id } = await setup();
  let h = await ok('getHandoff', { campaignId: id });
  assert.equal(h.campaign.clock, null);
  const noClock = await callTool('advanceTime', { campaignId: id, days: 1, reason: 'x' }, ctx);
  assert.match(noClock.error, /no clock/);
  await ok('setClock', { campaignId: id, day: 1, cycleLength: 28, verified: false, reason: 'seeded from repo: Day 1/28 ordered 2026-11-16, later play uncertified' });
  h = await ok('getHandoff', { campaignId: id });
  assert.match(h.clockWarning, /UNVERIFIED/);
  await ok('setClock', { campaignId: id, day: 3, hour: 6, reason: 'player confirmed Day 3/28' });
  const t = await ok('advanceTime', { campaignId: id, days: 2, hours: 18, reason: 'travel to Anubis' });
  assert.deepEqual([t.clock.day, t.clock.hour], [6, 0]);
  const t2 = await ok('advanceTime', { campaignId: id, hours: 14, reason: 'escrow review' });
  assert.deepEqual([t2.clock.day, t2.clock.hour], [6, 14]);
  h = await ok('getHandoff', { campaignId: id });
  assert.equal(h.clockWarning, undefined);
  assert.equal(h.campaign.clock.label, 'Cycle 1, Day 6/28, 14:00 (afternoon)');
  assert.equal(h.campaign.calendar.nextClose.daysUntil, 22);
  const timeEvents = (await ok('getLedger', { campaignId: id, types: ['time'] })).events;
  assert.equal(timeEvents.length, 4);
  assert.match(timeEvents.at(-1).summary, /escrow review\): Cycle 1, Day 6\/28, 00:00 \(night\) → Cycle 1, Day 6\/28, 14:00/);
});

test('time moves at most a week per call and never past an unclosed cycle', async () => {
  const { ok, ctx, id } = await setup();
  const call = (n, a) => callTool(n, a, ctx);
  await ok('setClock', { campaignId: id, day: 20, cycleLength: 28, reason: 'test' });
  assert.match((await call('advanceTime', { campaignId: id, days: 60, reason: 'long programme' })).error, /At most 7 days/);
  await ok('advanceTime', { campaignId: id, days: 6, reason: 'week' });
  assert.match((await call('advanceTime', { campaignId: id, days: 3, reason: 'voyage' })).error, /cycle 1 close \(day 28, 2 day/);
  assert.match((await call('closeCycle', { campaignId: id, summary: 'early' })).error, /closes on day 28/);
  const atClose = await ok('advanceTime', { campaignId: id, days: 2, reason: 'voyage' });
  assert.equal(atClose.closeDue, true);
  assert.match(atClose.closeNote, /cycle 1 close/);
  const closed = await ok('closeCycle', { campaignId: id, summary: 'Nothing to post in the test.' });
  assert.equal(closed.closed, 1);
  const after = await ok('advanceTime', { campaignId: id, days: 3, reason: 'voyage' });
  assert.equal(after.clock.label, 'Cycle 2, Day 3/28, 08:00 (morning)');
  assert.equal((await ok('getLedger', { campaignId: id, types: ['close'] })).events.length, 1);
});

test('setClock keeps the hour and cannot be used to skip time', async () => {
  const { ok, ctx, id } = await setup();
  const call = (n, a) => callTool(n, a, ctx);
  await ok('setClock', { campaignId: id, day: 10, hour: 6, cycleLength: 28, verified: false, reason: 'import' });
  const v = await ok('setClock', { campaignId: id, day: 10, reason: 'player confirmed' });
  assert.deepEqual([v.clock.hour, v.clock.verified], [6, true]);
  assert.match((await call('setClock', { campaignId: id, day: 40, reason: 'skip' })).error, /At most 7 days|cycle 1 close/);
  assert.equal((await ok('setClock', { campaignId: id, day: 12, reason: 'player correction' })).clock.day, 12);
  await ok('advanceTime', { campaignId: id, days: 7, reason: 'week' });
  await ok('advanceTime', { campaignId: id, days: 7, reason: 'week' });
  assert.match((await call('setClock', { campaignId: id, day: 30, reason: 'skip' })).error, /cycle 1 close/);
  assert.equal((await ok('setClock', { campaignId: id, day: 3, reason: 'player correction back' })).clock.day, 3);
});

test('a clock already past an unclosed cycle is frozen until the overdue closes are done in order', async () => {
  const { ok, ctx, id } = await setup();
  const call = (n, a) => callTool(n, a, ctx);
  await ok('setClock', { campaignId: id, day: 72, cycleLength: 28, reason: 'jumped 60 days earlier' });
  const h = await ok('getHandoff', { campaignId: id });
  assert.equal(h.campaign.calendar.overdueCloses, 2);
  assert.ok(h.refereeCheck.warnings.some((w) => /2 accounting close\(s\) overdue/.test(w)));
  assert.match((await call('advanceTime', { campaignId: id, hours: 2, reason: 'x' })).error, /Time is frozen: cycle 1/);
  assert.match((await call('closeCycle', { campaignId: id, cycle: 2, summary: 'x' })).error, /next cycle to close is cycle 1/);
  await ok('closeCycle', { campaignId: id, summary: 'cycle 1' });
  await ok('closeCycle', { campaignId: id, summary: 'cycle 2' });
  const t = await ok('advanceTime', { campaignId: id, hours: 2, reason: 'x' });
  assert.equal(t.calendar.overdueCloses, 0);
});

test('handoff gives the exact live state for a new conversation', async () => {
  const { ok, id } = await setup();
  await ok('createCharacter', { campaignId: id, partyMember: true, name: 'Lysa Renn', class: 'rogue', level: 17, abilityScores: { str: 8, dex: 20, con: 14, int: 12, wis: 16, cha: 12 }, maxHp: 122 });
  await ok('changeHp', { campaignId: id, characterId: 'lysa-renn', type: 'damage', amount: 20 });
  await ok('checkpoint', { campaignId: id, summary: 'Council session ends; offer authorised, unsigned.', scene: 'Aboard Cruelty in orbit of Anubis; Lysa checking escrow.', location: 'Cruelty, Anubis orbit' });
  const h = await ok('getHandoff', { campaignId: id, recentEvents: 3 });
  assert.equal(h.campaign.scene, 'Aboard Cruelty in orbit of Anubis; Lysa checking escrow.');
  assert.equal(h.characters.find((c) => c.id === 'lysa-renn').hp, 102);
  assert.equal(h.recentEvents.length, 3);
  assert.equal(h.recentEvents.at(-1).type, 'checkpoint');
  assert.equal(h.mirror, null);
});

test('checkpoint mirrors state + ledger to GitHub in one fast-forward commit, and only new events', async () => {
  const { ok, id, gh, store, ctx } = await setup({ mirror: true });
  await ok('recordEvent', { campaignId: id, type: 'decision', resolvedBy: 'own-choice', summary: 'Elias delegates the judicial follow-up to Rusk and Dast.' });
  const cp = await ok('checkpoint', { campaignId: id, summary: 'Scene ends.', scene: 'Cruelty, Anubis orbit.' });
  assert.ok(cp.mirror.committed, JSON.stringify(cp.mirror));
  assert.equal(gh.commits.length, 1);
  assert.equal(gh.head(), cp.mirror.committed);
  const paths = gh.trees[0].map((f) => f.path).sort();
  const month = new Date().toISOString().slice(0, 7);
  assert.deepEqual(paths, [
    'campaigns/st/live/HANDOFF_LIVE.md', 'campaigns/st/live/README.md', 'campaigns/st/live/STATE.json', `campaigns/st/live/ledger/${month}.md`,
  ].sort());
  const ledgerFile = gh.trees[0].find((f) => f.path.endsWith(`${month}.md`)).content;
  assert.match(ledgerFile, /\*\*#\d+\*\* .* `decision` Elias delegates the judicial follow-up/);
  assert.match(ledgerFile, /`checkpoint` Scene ends\./);
  const state = JSON.parse(gh.trees[0].find((f) => f.path.endsWith('STATE.json')).content);
  assert.equal(state.mirror, undefined); // mirror config itself is not published
  assert.equal(state.scene, 'Cruelty, Anubis orbit.');

  // Nothing new → no commit.
  const again = await syncCampaign(store, id, ctx.github);
  assert.equal(again.upToDate, true);
  assert.equal(gh.commits.length, 1);

  // New events → second commit on top of the first.
  await ok('rollDice', { campaignId: id, expression: '2d6', reason: 'escrow audit' });
  const second = await syncCampaign(store, id, ctx.github);
  assert.ok(second.committed);
  assert.equal(gh.commits[1].parents[0], gh.commits[0].sha);
  const ms = await store.getMirrorState(id);
  assert.equal(ms.lastSeq, (await store.get(id)).lastSeq);
  assert.equal(ms.lastError, null);
});

test('a GitHub failure is recorded and retried later, never lost', async () => {
  const { ok, id, store } = await setup({ mirror: true });
  const broken = new GitHub({ token: 'x', fetchImpl: async () => new Response('{"message":"Bad credentials"}', { status: 401 }) });
  await ok('recordEvent', { campaignId: id, type: 'fact', summary: 'A fact.' });
  const r = await syncCampaign(store, id, broken);
  assert.match(r.error, /401/);
  const ms = await store.getMirrorState(id);
  assert.equal(ms.lastSeq, 0);
  assert.match(ms.lastError, /Bad credentials/);
});

test('the sync endpoint is hidden behind the key and pushes mirrored campaigns', async () => {
  const srv = await startServer();
  try {
    const wrong = await fetch(`${srv.base}/functions/v1/solo-dnd/sync/${'z'.repeat(64)}`, { method: 'POST' });
    assert.equal(wrong.status, 404);
    const res = await fetch(`${srv.base}/functions/v1/solo-dnd/sync/${KEY}`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).results, []);
  } finally {
    srv.server.close();
  }
});
