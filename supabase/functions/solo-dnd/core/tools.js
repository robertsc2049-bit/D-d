// Every game action exposed to ChatGPT, as MCP tools.
// Each tool validates its input, loads the campaign from the store, changes it and saves it.
import { describeCharacter } from './rules.js';
import { rollD20, newId } from './dice.js';
import {
  HttpError, bad, text, int, advantageMode, safeRoll, logRoll, buildCharacter, updateCharacter, addItem, removeItem,
  changeCharacterHp, rest, awardXp, levelUp, characterCheck, startCombat, combatView, combatAttack, adjustCombatant,
  nextTurn, endCombat,
} from './game.js';
import { DM_GUIDE } from './guide.js';
import { syncCampaign } from './mirror.js';
import { calendar, advance, close, relabel } from './clock.js';
import { world, addThreat, updateThreat, worldTurn, threatView } from './world.js';
import { books, postTransaction, upsertAccount, setHolding, updateShip, findShip, financeView, fleetSummary } from './ledgers.js';

const now = () => new Date().toISOString();

// ---------- schema helpers ----------
const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const I = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const B = (description) => ({ type: 'boolean', description });
const list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const advantage = { type: 'string', enum: ['none', 'advantage', 'disadvantage'], description: 'Roll two d20s and keep the higher (advantage) or lower (disadvantage).' };
const ability = (description) => ({ type: 'string', enum: ['str', 'dex', 'con', 'int', 'wis', 'cha'], description });
const RESOLUTIONS = ['roll', 'own-choice', 'no-opposition', 'player-ruling'];
const resolvedByProp = { type: 'string', enum: RESOLUTIONS, description: 'How the outcome was decided. roll = by a check/attack/roll (give rollSeq). own-choice = only the player character\'s own choice, e.g. approving their own spending; nobody else had to agree. no-opposition = certain and unopposed (give why). player-ruling = the player, out of character, established a canon fact.' };
const campaignId = S('Campaign id, e.g. cmp_1a2b3c4d (from listCampaigns).');

const combatantSchema = {
  type: 'object',
  required: ['name', 'armorClass', 'maxHp'],
  properties: {
    name: S('e.g. "Goblin"'),
    count: I('How many identical copies (they get numbered).', { minimum: 1, maximum: 20 }),
    armorClass: I('AC'),
    maxHp: I('Hit points'),
    initiativeBonus: I('Usually the DEX modifier.'),
    xp: I('XP awarded when defeated.'),
    notes: S('Tactics, resistances, special abilities.'),
    attacks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['toHit', 'damage'],
        properties: { name: S('e.g. "Scimitar"'), toHit: I('Attack bonus, e.g. 4'), damage: S('Dice, e.g. "1d6+2"'), damageType: S('e.g. slashing') },
      },
    },
  },
};

// ---------- campaign views ----------
function campaignSummary(c) {
  return {
    id: c.id,
    name: c.name,
    character: c.character ? `${c.character.name}, level ${c.character.level} ${c.character.race} ${c.character.class}` : null,
    party: (c.party ?? []).map((p) => `${p.name} (${p.id}), level ${p.level} ${p.class}`),
    location: c.location,
    updatedAt: c.updatedAt,
  };
}

function campaignView(c, journal = 10) {
  return {
    id: c.id,
    name: c.name,
    setting: c.setting,
    tone: c.tone,
    location: c.location,
    inGameDate: c.inGameDate,
    clock: c.clock ?? null,
    scene: c.scene ?? null,
    ledgerSeq: c.lastSeq ?? 0,
    dmNotes: c.notes,
    character: describeCharacter(c.character),
    party: (c.party ?? []).map(describeCharacter),
    quests: c.quests,
    npcs: c.npcs,
    combat: combatView(c),
    recentJournal: c.journal.slice(-journal),
    journalEntriesTotal: c.journal.length,
    recentRolls: c.rollHistory.slice(-5),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

/** The lead character ("player", default) or a party member by id or name. */
function needCharacter(c, a = {}) {
  if (!c.character) throw bad('This campaign has no character yet. Create one with createCharacter.');
  const id = a.characterId;
  if (id === undefined || id === null || id === '' || id === 'player') return c.character;
  const key = String(id).toLowerCase();
  if (c.character.name.toLowerCase() === key) return c.character;
  const m = (c.party ?? []).find((p) => p.id === id || p.name.toLowerCase() === key);
  if (!m) throw new HttpError(404, `No character "${id}". Use "player" or a party id: ${(c.party ?? []).map((p) => p.id).join(', ') || 'none'}.`);
  return m;
}

function findNpc(c, idOrName, required) {
  const key = String(idOrName ?? '').trim().toLowerCase();
  const n = (c.npcs ?? []).find((x) => x.id === idOrName || x.name.toLowerCase() === key);
  if (!n && required) throw new HttpError(404, `No NPC "${idOrName}". Use getHandoff to see NPC ids and names.`);
  return n;
}

/** Relationship roster for handoffs: everyone recorded, living first. */
function relationshipView(c, { withNotes = true } = {}) {
  return [...(c.npcs ?? [])]
    .sort((x, y) => Number(y.alive) - Number(x.alive))
    .map((n) => ({
      id: n.id, name: n.name, role: n.role ?? null, attitude: n.attitude, relationship: n.relationship ?? null,
      recentChanges: (n.relationshipLog ?? []).slice(-3).map((r) => `${r.day ? `${r.day}: ` : ''}${r.note}`),
      location: n.location, alive: n.alive,
      ...(withNotes && n.notes ? { dmNotes: n.notes.length > 600 ? `${n.notes.slice(0, 600)}… (full: getCampaign)` : n.notes } : {}),
    }));
}

const slug = (name) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'member';

function doRoll(a) {
  const count = int(a.count, 'count', { min: 1, max: 20 }) ?? 1;
  const reason = text(a.reason, 'reason', { max: 200 }) ?? null;
  const mode = advantageMode(a.advantage);
  if (mode !== 'none') {
    const expr = text(a.expression, 'expression', { max: 100 }) ?? '1d20';
    const m = expr.replace(/\s+/g, '').match(/^1?d20([+-]\d+)?$/i);
    if (!m) throw bad('Advantage/disadvantage only applies to a single d20 roll like "1d20+5".');
    const mod = Number(m[1] ?? 0);
    const results = Array.from({ length: count }, () => {
      const d = rollD20(mode);
      return { d20: d, modifier: mod, total: d.natural + mod };
    });
    return { reason, expression: expr, advantage: mode, results, ...(count === 1 ? { total: results[0].total } : {}) };
  }
  const expr = text(a.expression, 'expression', { required: true, max: 100 });
  const results = Array.from({ length: count }, () => safeRoll(expr));
  return count === 1 ? { reason, ...results[0] } : { reason, results, totals: results.map((r) => r.total) };
}

// ---------- tool table ----------
// kind: 'read' (no save), 'write' (loads + saves campaign), 'global' (no campaign), 'destructive'.
const TOOLS = [
  {
    name: 'getDmGuide',
    title: 'Read the Dungeon Master guide',
    description: 'Returns the full Dungeon Master rules and play guide. Call this once at the start of every conversation, before anything else, and follow it.',
    kind: 'global',
    properties: {},
    run: async () => ({ guide: DM_GUIDE }),
  },
  {
    name: 'listCampaigns',
    title: 'List saved campaigns',
    description: 'List all saved campaigns, most recently played first. Call at the start of a chat to find the campaign to resume.',
    kind: 'global',
    properties: {},
    run: async (a, { store }) => ({ campaigns: (await store.list()).map(campaignSummary) }),
  },
  {
    name: 'createCampaign',
    title: 'Start a new campaign',
    description: 'Create a new campaign. Returns its id; pass that id to every other tool.',
    kind: 'global',
    required: ['name'],
    properties: {
      name: S('Campaign title'),
      setting: S('World/setting summary the DM should remember.'),
      tone: S('e.g. "grim and gritty", "lighthearted", "horror"'),
      location: S('Starting location'),
      inGameDate: S('In-world date/time, free text'),
      notes: S('Secret DM notes: plot outline, villain plans. Never shown to the player.'),
    },
    run: async (a, { store }) => {
      const c = {
        id: newId('cmp'),
        name: text(a.name, 'name', { required: true, max: 100 }),
        setting: text(a.setting, 'setting', { max: 4000 }) ?? null,
        tone: text(a.tone, 'tone', { max: 200 }) ?? null,
        location: text(a.location, 'location', { max: 200 }) ?? null,
        inGameDate: text(a.inGameDate, 'inGameDate', { max: 100 }) ?? null,
        notes: text(a.notes, 'notes', { max: 8000 }) ?? null,
        character: null,
        quests: [],
        npcs: [],
        journal: [],
        rollHistory: [],
        combat: null,
        createdAt: now(),
        updatedAt: now(),
      };
      await store.create(c);
      return campaignView(c);
    },
  },
  {
    name: 'getCampaign',
    title: 'Load full campaign state',
    description: 'Everything needed to resume play: character sheet with all bonuses, quests, NPCs, current combat, recent journal and secret DM notes.',
    kind: 'read',
    properties: { journalEntries: I('How many recent journal entries to include (default 10).', { minimum: 0, maximum: 50 }) },
    run: async (a, { campaign }) => campaignView(campaign, int(a.journalEntries, 'journalEntries', { min: 0, max: 50 }) ?? 10),
  },
  {
    name: 'updateCampaign',
    title: 'Update campaign details',
    description: 'Update location, in-game date, setting, tone or secret DM notes. Use appendNotes to add a line to the DM notes without rewriting them.',
    kind: 'write',
    properties: {
      name: S('Title'), setting: S('Setting'), tone: S('Tone'), location: S('Current location'),
      inGameDate: S('In-world date/time'), notes: S('Replace all DM notes'), appendNotes: S('Add a line to the DM notes'),
      scene: S('One or two sentences: the current scene and who is where (shown at the top of every handoff)'),
      complicationOn: I('d20 result (2-21) at or above which a complication arises per day of passing time; default 17 (20%); 21 = never', { minimum: 2, maximum: 21 }),
    },
    run: async (a, { campaign: c, emit }) => {
      const fields = { name: 100, setting: 4000, tone: 200, location: 200, inGameDate: 100, notes: 8000, scene: 1000 };
      const changed = [];
      for (const [k, max] of Object.entries(fields)) {
        if (a[k] !== undefined) {
          c[k] = text(a[k], k, { max }) ?? null;
          changed.push(k);
        }
      }
      if (a.appendNotes) {
        c.notes = [c.notes, text(a.appendNotes, 'appendNotes', { max: 2000 })].filter(Boolean).join('\n');
        changed.push('appendNotes');
      }
      if (a.complicationOn !== undefined) {
        world(c).world.complicationOn = int(a.complicationOn, 'complicationOn', { min: 2, max: 21 });
        changed.push('complicationOn');
      }
      if (c.notes && c.notes.length > 8000) c.notes = c.notes.slice(-8000);
      if (changed.length) {
        const shown = Object.fromEntries(changed.filter((k) => k !== 'notes' && k !== 'appendNotes').map((k) => [k, a[k]]));
        emit(a.scene !== undefined ? 'scene' : 'campaign', `Campaign updated: ${changed.join(', ')}${a.location ? ` (location: ${a.location})` : ''}`, shown);
      }
      return campaignView(c);
    },
  },
  {
    name: 'deleteCampaign',
    title: 'Delete a campaign',
    description: 'Permanently delete a campaign. Only when the player explicitly asks.',
    kind: 'destructive',
    properties: {},
    run: async (a, { store, campaign }) => {
      await store.delete(campaign.id);
      return { deleted: campaign.id };
    },
  },
  {
    name: 'createCharacter',
    title: 'Create the player character',
    description: 'Create (or replace) the lead character, or with partyMember true add/replace a playable party member (gets an id for characterId). Server computes modifiers, proficiency, HP, saves and skills.',
    kind: 'write',
    required: ['name', 'class', 'abilityScores'],
    properties: {
      name: S('Character name'),
      partyMember: B('Add as an additional playable party member instead of replacing the lead character'),
      race: S('e.g. Elf, Dwarf, Human'),
      class: S('e.g. fighter, wizard, rogue'),
      subclass: S('Optional'),
      background: S('e.g. Acolyte, Criminal'),
      alignment: S('Optional'),
      level: I('Starting level, default 1', { minimum: 1, maximum: 20 }),
      abilityScores: {
        type: 'object',
        description: 'All six scores, racial bonuses already applied.',
        required: ['str', 'dex', 'con', 'int', 'wis', 'cha'],
        properties: { str: I('Strength'), dex: I('Dexterity'), con: I('Constitution'), int: I('Intelligence'), wis: I('Wisdom'), cha: I('Charisma') },
      },
      armorClass: I('AC from armor/shield. Default 10 + DEX mod.'),
      checkBonus: I('Standing bonus to every ability check incl. skills and initiative, e.g. 1 for a Stone of Good Luck'),
      saveBonus: I('Standing bonus to every saving throw, e.g. 1 for a Stone of Good Luck'),
      reliableTalent: B('Rogue 11+ Reliable Talent: proficient skill checks treat a d20 of 9 or lower as 10'),
      initiativeBonus: I('Extra initiative bonus from feats/items, e.g. 5 for Alert'),
      passiveBonus: I('Extra bonus to passive Perception and Investigation, e.g. 5 for Observant'),
      maxHp: I('Override computed max HP.'),
      speed: I('Default 30'),
      skillProficiencies: list('e.g. ["stealth","perception"]'),
      expertise: list('Skills with double proficiency'),
      savingThrowProficiencies: list('Override class default, e.g. ["dex","int"]'),
      features: list('Class/race features, feats, traits'),
      spellcastingAbility: ability('For casters'),
      spells: list('Known/prepared spells and cantrips'),
      spellSlots: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Max slots per level, e.g. {"1":2}' },
      gold: I('Starting gold'),
      inventory: { type: 'array', items: { type: 'object', properties: { name: S('Item'), quantity: I('Qty'), notes: S('Stats/notes'), equipped: B('Equipped') } } },
      personality: S('Traits, ideals, bonds, flaws'),
      backstory: S('Backstory'),
    },
    run: async (a, { campaign: c, emit }) => {
      const ch = buildCharacter(a);
      if (!a.partyMember) {
        c.character = { ...ch, id: 'player' };
        emit('character', `Lead character set: ${ch.name}, level ${ch.level} ${ch.class}`, { hp: ch.maxHp, ac: ch.armorClass, xp: ch.xp });
        return describeCharacter(c.character);
      }
      if (!c.character) throw bad('Create the lead character first, then add party members.');
      c.party = c.party ?? [];
      const id = slug(ch.name);
      const existing = c.party.findIndex((p) => p.id === id);
      const member = { ...ch, id };
      if (existing >= 0) c.party[existing] = member;
      else {
        if (c.party.length >= 12) throw bad('At most 12 party members.');
        c.party.push(member);
      }
      emit('character', `Party member ${existing >= 0 ? 'replaced' : 'added'}: ${ch.name} (${id}), level ${ch.level} ${ch.class}`, { hp: ch.maxHp, ac: ch.armorClass, xp: ch.xp });
      return describeCharacter(member);
    },
  },
  {
    name: 'updateCharacter',
    title: 'Update the character sheet',
    description: 'Change any sheet field. Also: expendSpellSlot (level), goldChange (+/-), addCondition/removeCondition, addFeature, inspiration. Use changeHp for damage/healing.',
    kind: 'write',
    properties: {
      name: S('Name'), race: S('Race'), subclass: S('Subclass'), background: S('Background'), alignment: S('Alignment'),
      abilityScores: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Only the scores that change, e.g. {"str":16}' },
      armorClass: I('New AC'), speed: I('Speed'), maxHp: I('New max HP'),
      checkBonus: I('Standing bonus to every ability check incl. skills and initiative, e.g. 1 for a Stone of Good Luck'),
      saveBonus: I('Standing bonus to every saving throw, e.g. 1 for a Stone of Good Luck'),
      reliableTalent: B('Rogue 11+ Reliable Talent: proficient skill checks treat a d20 of 9 or lower as 10'),
      initiativeBonus: I('Extra initiative bonus from feats/items, e.g. 5 for Alert'),
      passiveBonus: I('Extra bonus to passive Perception and Investigation, e.g. 5 for Observant'),
      skillProficiencies: list('Full replacement list'), expertise: list('Full replacement list'),
      savingThrowProficiencies: list('Full replacement list'),
      features: list('Full replacement list'), addFeature: S('Append one feature'),
      spellcastingAbility: ability('Casting ability'),
      spells: list('Full replacement list'),
      spellSlots: { type: 'object', additionalProperties: { type: 'integer' }, description: 'New max slots per level; resets used slots.' },
      expendSpellSlot: I('Spend one slot of this level', { minimum: 1, maximum: 9 }),
      restoreSpellSlot: I('Regain one slot of this level', { minimum: 1, maximum: 9 }),
      goldChange: I('Add (positive) or spend (negative) gold'),
      inspiration: B('Has inspiration'),
      conditions: list('Full replacement list'), addCondition: S('e.g. poisoned'), removeCondition: S('e.g. poisoned'),
      personality: S('Personality'), backstory: S('Backstory'),
    },
    run: async (a, { campaign: c, emit }) => {
      const ch = needCharacter(c, a);
      updateCharacter(ch, a);
      const { campaignId: _c, characterId: _id, ...changes } = a;
      emit('character', `${ch.name} sheet updated: ${Object.keys(changes).join(', ')}`, changes);
      return describeCharacter(ch);
    },
  },
  {
    name: 'changeHp',
    title: 'Damage or heal the character',
    description: 'Apply damage, healing or temporary HP to the player character outside of combatAttack. Handles temp HP, dropping to 0, death save failures and massive damage.',
    kind: 'write',
    required: ['type', 'amount'],
    properties: {
      type: { type: 'string', enum: ['damage', 'heal', 'temp'] },
      amount: I('Amount', { minimum: 0 }),
      critical: B('Was it a critical hit (matters at 0 HP)'),
      reason: S('e.g. "fell into a pit"'),
    },
    run: async (a, { campaign: c, emit }) => {
      const ch = needCharacter(c, a);
      const type = a.type ?? 'damage';
      if (!['damage', 'heal', 'temp'].includes(type)) throw bad('"type" must be damage, heal or temp.');
      const amount = int(a.amount, 'amount', { required: true, min: 0, max: 10000 });
      const r = changeCharacterHp(ch, { type, amount, critical: Boolean(a.critical) });
      emit('hp', `${ch.name} ${type === 'damage' ? 'takes' : type === 'heal' ? 'heals' : 'gains temp HP'} ${amount}${a.reason ? ` (${a.reason})` : ''}: HP ${r.after.hp}/${r.after.maxHp}${r.dead ? ' DEAD' : ''}`, { before: r.before, after: r.after, notes: r.notes });
      return { type, amount, reason: a.reason ?? null, ...r, conditions: ch.conditions, deathSaves: ch.deathSaves };
    },
  },
  {
    name: 'rest',
    title: 'Take a short or long rest',
    description: 'Short rest: spend hit dice to heal (server rolls). Long rest: restore HP, spell slots and half of hit dice.',
    kind: 'write',
    required: ['type'],
    properties: { type: { type: 'string', enum: ['short', 'long'] }, hitDiceToSpend: I('Short rest only', { minimum: 0 }) },
    run: async (a, { campaign: c, emit }) => {
      const ch = needCharacter(c, a);
      if (c.combat) throw bad('You cannot rest during combat. End combat first.');
      if (a.type !== 'short' && a.type !== 'long') throw bad('"type" must be "short" or "long".');
      const r = rest(ch, { type: a.type, hitDiceToSpend: int(a.hitDiceToSpend, 'hitDiceToSpend', { min: 0, max: 20 }) ?? 0 });
      emit('rest', `${ch.name} takes a ${a.type} rest: HP ${ch.hp}/${ch.maxHp}`, { type: a.type, hitDiceSpent: r.hitDiceSpent, rolls: r.rolls, healed: r.healed });
      return r;
    },
  },
  {
    name: 'awardXp',
    title: 'Award experience points',
    description: 'Give XP for milestones, roleplay or non-combat victories. The response says if the character can level up.',
    kind: 'write',
    required: ['amount'],
    properties: { amount: I('XP', { minimum: 0 }), reason: S('Why') },
    run: async (a, { campaign: c, emit }) => {
      const ch = needCharacter(c, a);
      const r = awardXp(ch, int(a.amount, 'amount', { required: true, min: 0, max: 1000000 }));
      if (a.reason) r.reason = text(a.reason, 'reason', { max: 200 });
      emit('xp', `${ch.name} +${r.awarded} XP${r.reason ? ` (${r.reason})` : ''}: total ${r.xp}${r.canLevelUp ? ' — can level up' : ''}`, { awarded: r.awarded, total: r.xp, reason: r.reason ?? null });
      return r;
    },
  },
  {
    name: 'levelUp',
    title: 'Level up the character',
    description: 'Raise level by one and add HP (average or rolled). Afterwards add new features/spells with updateCharacter.',
    kind: 'write',
    properties: { hpMethod: { type: 'string', enum: ['average', 'roll'] } },
    run: async (a, { campaign: c, emit }) => {
      const hpMethod = a.hpMethod ?? 'average';
      if (!['average', 'roll'].includes(hpMethod)) throw bad('"hpMethod" must be "average" or "roll".');
      const ch = needCharacter(c, a);
      const r = levelUp(ch, { hpMethod });
      emit('xp', `${ch.name} reaches level ${r.level} (+${r.hpGained} HP, max ${r.maxHp})`, { level: r.level, hpGained: r.hpGained, hpRoll: r.hpRoll });
      return { ...r, character: describeCharacter(ch) };
    },
  },
  {
    name: 'manageInventory',
    title: 'Add, remove or equip items',
    description: 'Add, remove, equip or unequip an inventory item by name. Use updateCharacter goldChange for money.',
    kind: 'write',
    required: ['action', 'name'],
    properties: {
      action: { type: 'string', enum: ['add', 'remove', 'equip', 'unequip'] },
      name: S('Item name'),
      quantity: I('Default 1', { minimum: 1 }),
      notes: S('Item stats or description, e.g. "1d8 slashing, versatile 1d10"'),
      equipped: B('Equip when adding'),
    },
    run: async (a, { campaign: c, emit }) => {
      const ch = needCharacter(c, a);
      const action = a.action ?? 'add';
      let item;
      if (action === 'add') item = addItem(ch, a);
      else if (action === 'remove') item = removeItem(ch, a);
      else if (action === 'equip' || action === 'unequip') {
        item = ch.inventory.find((i) => i.name.toLowerCase() === String(a.name ?? '').toLowerCase() || i.id === a.name);
        if (!item) throw new HttpError(404, `"${a.name}" is not in the inventory.`);
        item.equipped = action === 'equip';
      } else throw bad('"action" must be add, remove, equip or unequip.');
      emit('item', `${ch.name}: ${action} ${action === 'add' || action === 'remove' ? `${int(a.quantity, 'quantity') ?? 1} × ` : ''}${item.name}`, { action, item: item.name, notes: a.notes ?? null });
      return { action, item, inventory: ch.inventory, gold: ch.gold };
    },
  },
  {
    name: 'rollDice',
    title: 'Roll dice',
    description: 'Roll any dice expression fairly, e.g. "1d20+3", "8d6", "4d6kh3", "2d6+1d4-1". Use for monster saves, spell damage, random tables. Set count to repeat (e.g. 6 for ability scores).',
    kind: 'write',
    required: ['expression'],
    properties: {
      expression: S('Dice expression'),
      reason: S('What the roll is for'),
      advantage,
      count: I('Repeat the roll N times', { minimum: 1, maximum: 20 }),
    },
    run: async (a, { campaign: c, emit }) => {
      const r = doRoll(a);
      const result = r.total ?? r.totals ?? r.results?.map((x) => x.total);
      logRoll(c, { reason: r.reason, expression: a.expression, result });
      emit('roll', `${r.reason ?? 'Roll'}: ${r.breakdown ?? `${a.expression} → ${JSON.stringify(result)}`}`, { expression: a.expression, result, advantage: r.advantage ?? null });
      return r;
    },
  },
  {
    name: 'makeCheck',
    title: 'Roll a check for the character',
    description: 'Roll a skill check, ability check, saving throw, attack, initiative or death save for the lead character or a party member (characterId), using their sheet. Give a DC for success/failure.',
    kind: 'write',
    required: ['kind'],
    properties: {
      kind: { type: 'string', enum: ['skill', 'ability', 'save', 'attack', 'initiative', 'death_save'] },
      skill: S('For kind=skill, e.g. "stealth", "sleight_of_hand"'),
      ability: ability("For ability/save/attack, or to override a skill's ability"),
      dc: I('Difficulty class (or target AC for attacks)'),
      advantage,
      bonus: I('Extra modifier, e.g. +2 or -2'),
      proficient: B('Attack only: proficient with the weapon (default true)'),
      damage: S('Attack only: weapon dice like "1d8"; ability mod added and rolled on hit'),
      reason: S('What the check is for'),
    },
    run: async (a, { campaign: c, emit }) => {
      const ch = needCharacter(c, a);
      const r = { character: ch.name, ...characterCheck(ch, a) };
      if (a.reason) r.reason = text(a.reason, 'reason', { max: 200 });
      logRoll(c, { reason: r.reason ?? r.label ?? r.kind, result: r.total ?? r.d20?.natural, success: r.success });
      const outcome = r.success === undefined ? '' : ` vs DC ${r.dc}: ${r.success ? 'success' : 'failure'}`;
      emit('check', r.kind === 'death_save'
        ? `${ch.name} death save: d20 ${r.d20.natural} (successes ${r.deathSaves.successes}, failures ${r.deathSaves.failures})${r.dead ? ' — DIES' : ''}`
        : `${ch.name} ${r.label}${r.reason ? ` (${r.reason})` : ''}: ${r.breakdown}${outcome}`, { kind: r.kind, total: r.total ?? null, natural: r.d20?.natural, dc: r.dc ?? null, success: r.success ?? null });
      return r;
    },
  },
  {
    name: 'addQuest',
    title: 'Add a quest',
    description: 'Record a new quest or plot hook the character has taken on.',
    kind: 'write',
    required: ['title'],
    properties: { title: S('Quest title'), description: S('Details'), giver: S('Who gave it'), reward: S('Promised reward') },
    run: async (a, { campaign: c, emit }) => {
      const q = {
        id: newId('qst'),
        title: text(a.title, 'title', { required: true, max: 120 }),
        description: text(a.description, 'description', { max: 2000 }) ?? null,
        giver: text(a.giver, 'giver', { max: 100 }) ?? null,
        reward: text(a.reward, 'reward', { max: 300 }) ?? null,
        status: 'active',
        progress: [],
        createdAt: now(),
      };
      c.quests.push(q);
      emit('quest', `Quest added: ${q.title}${q.giver ? ` (from ${q.giver})` : ''}`, { id: q.id, reward: q.reward });
      return q;
    },
  },
  {
    name: 'updateQuest',
    title: 'Update a quest',
    description: "Add a progress note or change a quest's status to completed, failed or abandoned.",
    kind: 'write',
    required: ['questId'],
    properties: {
      questId: S('Quest id, e.g. qst_1a2b3c4d'),
      status: { type: 'string', enum: ['active', 'completed', 'failed', 'abandoned'] },
      progressNote: S('What just happened with this quest'),
      title: S('Title'), description: S('Description'), giver: S('Giver'), reward: S('Reward'),
    },
    run: async (a, { campaign: c, emit }) => {
      const q = c.quests.find((x) => x.id === a.questId);
      if (!q) throw new HttpError(404, 'No such quest. Use getCampaign to see quest ids.');
      if (a.status !== undefined) {
        if (!['active', 'completed', 'failed', 'abandoned'].includes(a.status)) throw bad('"status" must be active, completed, failed or abandoned.');
        q.status = a.status;
      }
      for (const [k, max] of Object.entries({ title: 120, description: 2000, giver: 100, reward: 300 })) {
        if (a[k] !== undefined) q[k] = text(a[k], k, { max }) ?? null;
      }
      if (a.progressNote) q.progress.push(text(a.progressNote, 'progressNote', { max: 500 }));
      emit('quest', `Quest "${q.title}"${a.status ? ` → ${a.status}` : ''}${a.progressNote ? `: ${a.progressNote}` : ''}`, { id: q.id, status: q.status });
      return q;
    },
  },
  {
    name: 'addNpc',
    title: 'Remember an NPC or companion',
    description: 'Save a named character (NPC or companion) with their relationship to the lead character, so it stays consistent across conversations. Appears in every getHandoff.',
    kind: 'write',
    required: ['name'],
    properties: {
      name: S('Name'),
      role: S('Who they are to the party, e.g. "companion (party id lysa-renn)", "ally, Orthell council", "rival"'),
      description: S('Looks, voice, personality'),
      location: S('Where they are now'),
      attitude: S('friendly / neutral / hostile / etc.'),
      relationship: S('Current standing with the lead character, in 1-3 sentences: trust, debts, promises, tensions, romance'),
      notes: S('DM-only: secrets, motives, hidden history. Never revealed to the player.'),
    },
    run: async (a, { campaign: c, emit }) => {
      const name = text(a.name, 'name', { required: true, max: 100 });
      if (findNpc(c, name, false)) throw bad(`"${name}" is already recorded. Use updateNpc.`);
      const n = {
        id: newId('npc'),
        name,
        role: text(a.role, 'role', { max: 200 }) ?? null,
        description: text(a.description, 'description', { max: 1000 }) ?? null,
        location: text(a.location, 'location', { max: 200 }) ?? null,
        attitude: text(a.attitude, 'attitude', { max: 60 }) ?? 'neutral',
        relationship: text(a.relationship, 'relationship', { max: 1500 }) ?? null,
        relationshipLog: [],
        notes: text(a.notes, 'notes', { max: 4000 }) ?? null,
        alive: true,
      };
      c.npcs.push(n);
      emit('npc', `NPC recorded: ${n.name}${n.role ? `, ${n.role}` : ''} (${n.attitude})${n.relationship ? ` — ${n.relationship}` : ''}`, { id: n.id });
      return n;
    },
  },
  {
    name: 'updateNpc',
    title: 'Update an NPC or relationship',
    description: "Change an NPC's attitude, relationship with the lead, location or notes, or mark them dead. Use relationshipNote the moment a relationship shifts (trust gained/lost, promise made/broken, confession, betrayal).",
    kind: 'write',
    required: ['npcId'],
    properties: {
      npcId: S('NPC id (npc_...) or exact name'),
      name: S('Name'), role: S('Role'), description: S('Description'), location: S('Location'), attitude: S('Attitude'),
      relationship: S('Replace the current-standing summary'),
      relationshipNote: S('What just changed between them and the lead, in one sentence (kept as dated history)'),
      notes: S('Replace DM-only notes'), appendNotes: S('Add a DM-only note'), alive: B('Alive?'),
    },
    run: async (a, { campaign: c, emit }) => {
      const n = findNpc(c, a.npcId, true);
      for (const [k, max] of Object.entries({ name: 100, role: 200, description: 1000, location: 200, attitude: 60, relationship: 1500, notes: 4000 })) {
        if (a[k] !== undefined) n[k] = text(a[k], k, { max }) ?? null;
      }
      if (a.appendNotes) n.notes = [n.notes, text(a.appendNotes, 'appendNotes', { max: 1000 })].filter(Boolean).join('\n').slice(-4000);
      if (a.relationshipNote) {
        n.relationshipLog = n.relationshipLog ?? [];
        n.relationshipLog.push({ at: now(), day: c.clock?.label ?? null, note: text(a.relationshipNote, 'relationshipNote', { max: 500 }) });
        if (n.relationshipLog.length > 50) n.relationshipLog.splice(0, n.relationshipLog.length - 50);
      }
      if (a.alive !== undefined) n.alive = Boolean(a.alive);
      const { campaignId: _c, npcId: _n, notes: _no, appendNotes: _an, ...shown } = a;
      const secret = a.notes !== undefined || a.appendNotes ? ' (+DM notes)' : '';
      emit('npc', `NPC ${n.name} updated: ${a.relationshipNote ?? Object.keys(shown).join(', ')}${secret}`, shown);
      return n;
    },
  },
  {
    name: 'addJournalEntry',
    title: 'Write to the adventure journal',
    description: "Save a short summary of what just happened (scene end, big decision, discovery). This is the campaign's long-term memory. Optionally updates current location/date.",
    kind: 'write',
    required: ['entry'],
    properties: { entry: S('Summary, 1-5 sentences'), location: S('Current location'), inGameDate: S('In-world date/time') },
    run: async (a, { campaign: c, emit }) => {
      const e = {
        id: newId('jrn'),
        at: now(),
        inGameDate: text(a.inGameDate, 'inGameDate', { max: 100 }) ?? c.inGameDate,
        location: text(a.location, 'location', { max: 200 }) ?? c.location,
        entry: text(a.entry, 'entry', { required: true, max: 4000 }),
      };
      if (a.location) c.location = e.location;
      if (a.inGameDate) c.inGameDate = e.inGameDate;
      c.journal.push(e);
      emit('journal', e.entry, { location: e.location, inGameDate: e.inGameDate });
      return e;
    },
  },
  {
    name: 'getJournal',
    title: 'Read the adventure journal',
    description: 'Read older journal entries (newest last). Use offset to page further back.',
    kind: 'read',
    properties: { limit: I('Default 30', { minimum: 1, maximum: 200 }), offset: I('Skip this many of the newest entries', { minimum: 0 }) },
    run: async (a, { campaign: c }) => {
      const limit = int(a.limit, 'limit', { min: 1, max: 200 }) ?? 30;
      const offset = int(a.offset, 'offset', { min: 0 }) ?? 0;
      const end = c.journal.length - offset;
      return { total: c.journal.length, entries: c.journal.slice(Math.max(0, end - limit), Math.max(0, end)) };
    },
  },
  {
    name: 'startCombat',
    title: 'Start combat',
    description: 'Start an encounter: enemies (plus party members and NPC allies) with AC, HP, attacks, XP. Rolls initiative for all. Returns balanceCheck: obey it before round 1. addToExisting adds reinforcements.',
    kind: 'write',
    required: ['enemies'],
    properties: {
      enemies: { type: 'array', items: combatantSchema, description: 'Foes. May be empty only when addToExisting just adds party members.' },
      includeParty: B('Every playable party member joins the fight alongside the lead'),
      partyMembers: list('Ids of the party members who join (from getCampaign party)'),
      allies: { type: 'array', items: combatantSchema, description: 'Friendly NPCs/companions fighting alongside' },
      playerInitiative: I('Use if the player rolled initiative themselves'),
      playerInitiativeBonus: I('Extra initiative bonus (e.g. Alert feat)'),
      addToExisting: B('Add these to the current fight'),
    },
    run: async (a, { campaign: c, emit }) => {
      const r = startCombat(c, a);
      emit('combat', `${a.addToExisting ? 'Joined combat' : 'Combat started'}: ${r.initiativeOrder.map((x) => `${x.name} ${x.initiative}`).join(', ')} (balance: ${r.balanceCheck.rating})`, { round: r.round, order: r.initiativeOrder.map((x) => ({ id: x.id, name: x.name, initiative: x.initiative })) });
      return r;
    },
  },
  {
    name: 'getCombat',
    title: 'Get combat state',
    description: 'Current round, whose turn it is, initiative order, HP and conditions of every combatant.',
    kind: 'read',
    properties: {},
    run: async (a, { campaign: c }) => combatView(c) ?? { active: false },
  },
  {
    name: 'combatAttack',
    title: 'Resolve an attack',
    description: 'Roll an attack between combatants (ids from combat state; lead is "player", party members use their id). Rolls to hit vs AC, rolls damage (crits doubled), applies it. Hero attacks need damageDice or damage.',
    kind: 'write',
    required: ['attackerId', 'targetId'],
    properties: {
      attackerId: S('Combatant id or "player"'),
      targetId: S('Combatant id or "player"'),
      attackName: S("Monster attack name, or the player's weapon/spell name"),
      advantage,
      ability: ability('Player only: attack ability (default str; dex for finesse/ranged)'),
      damageDice: S('Player only: weapon dice, e.g. "1d8"; ability mod is added'),
      proficient: B('Player only, default true'),
      bonus: I('Player only: extra to-hit bonus (magic weapon, Archery style)'),
      toHit: I('Override total attack bonus (e.g. spell attack)'),
      damage: S('Override full damage expression, e.g. "1d10" for Fire Bolt'),
      targetHelplessWithin5ft: B('Target is the unconscious player within 5 ft (auto-crit)'),
      halveDamage: B('Target takes half damage, rounded down (Uncanny Dodge reaction, resistance). Use this instead of healing afterwards'),
      halveReason: S('e.g. "Uncanny Dodge", "fire resistance"'),
    },
    run: async (a, { campaign: c, emit }) => {
      const r = combatAttack(c, a);
      emit('combat', `${r.attacker} → ${r.target} (${r.attack}): ${r.total} vs AC ${r.targetArmorClass} ${r.hit ? `HIT${r.critical ? ' (CRIT)' : ''} for ${r.damageDealt}${r.halved ? ` (halved from ${r.halved.rolled}, ${r.halved.why})` : ''}${r.targetStatus ? `, ${r.target} HP ${r.targetStatus.hp}/${r.targetStatus.maxHp}` : ''}` : 'miss'}`, { natural: r.d20.natural, total: r.total, hit: r.hit, critical: r.critical, damage: r.damageDealt ?? 0 });
      return r;
    },
  },
  {
    name: 'adjustCombatant',
    title: 'Damage, heal or set conditions',
    description: "Apply damage/healing that isn't a normal attack (save spells, traps, potions), add/remove conditions, or mark an enemy as fled/surrendered (defeated).",
    kind: 'write',
    required: ['combatantId'],
    properties: {
      combatantId: S('Combatant id or "player"'),
      type: { type: 'string', enum: ['damage', 'heal', 'temp'] },
      amount: I('HP amount', { minimum: 0 }),
      reason: S('e.g. "Burning Hands, failed DEX save"'),
      addCondition: S('e.g. prone, frightened'),
      removeCondition: S('Condition to remove'),
      defeated: B('Enemies only: remove from (true) or return to (false) the fight'),
    },
    run: async (a, { campaign: c, emit }) => {
      const r = adjustCombatant(c, a.combatantId, a);
      const what = [a.amount !== undefined ? `${a.type ?? 'damage'} ${a.amount}` : null, a.addCondition ? `+${a.addCondition}` : null, a.removeCondition ? `-${a.removeCondition}` : null, a.defeated !== undefined ? (a.defeated ? 'out of the fight' : 'back in the fight') : null].filter(Boolean).join(', ');
      emit('combat', `${r.combatant}: ${what}${a.reason ? ` (${a.reason})` : ''}${r.status ? ` → HP ${r.status.hp}/${r.status.maxHp}` : ''}`, { amount: a.amount ?? null, type: a.type ?? null });
      return r;
    },
  },
  {
    name: 'nextTurn',
    title: 'Advance to the next turn',
    description: 'End the current turn and move to the next combatant in initiative order (skips defeated enemies). Tells you whose turn it is.',
    kind: 'write',
    properties: {},
    run: async (a, { campaign: c }) => nextTurn(c),
  },
  {
    name: 'endCombat',
    title: 'End combat and award XP',
    description: 'Finish the encounter. Awards XP for defeated enemies (or xpOverride) and reports if the character can level up.',
    kind: 'write',
    properties: { xpOverride: I('Award this XP instead') },
    run: async (a, { campaign: c, emit }) => {
      const r = endCombat(c, a);
      emit('combat', `Combat ended after ${r.rounds} round(s): defeated ${r.defeated.join(', ') || 'none'}; survivors ${r.survivors.join(', ') || 'none'}`, { party: r.party, xpByCharacter: r.xpByCharacter, totalXp: r.totalXp });
      return r;
    },
  },
  {
    name: 'getFinances',
    title: 'Read accounts, equity and recurring lines',
    description: 'Exact current balances of every account (never converted between currencies), recurring per-cycle lines, equity/ownership of every business, and audit qualifications. Read this before any money decision or close.',
    kind: 'read',
    properties: {},
    run: async (a, { campaign: c }) => financeView(c),
  },
  {
    name: 'postTransaction',
    title: 'Post money in, out or between accounts',
    description: 'The ONLY way money moves. Single posting (account + signed amount) or same-currency transfer (fromAccount, toAccount, positive amount). Recorded in the ledger with before/after balances. Never posts cross-currency conversions implicitly.',
    kind: 'write',
    required: ['amount', 'reason'],
    properties: {
      account: S('Account id or name for a single posting'),
      fromAccount: S('Transfer source account'),
      toAccount: S('Transfer destination account'),
      amount: { type: 'number', description: 'Signed amount for a single posting (+ in, - out); positive for transfers' },
      reason: S('What it is for, with counterparty and terms'),
      allowNegative: B('Allow a cash/inventory account to go negative (overdraft) — only if canon allows it'),
    },
    run: async (a, { campaign: c, emit }) => {
      const r = postTransaction(c, a);
      emit('money', `${r.reason}: ${r.changes.map((x) => `${x.name} ${x.delta >= 0 ? '+' : ''}${x.delta.toLocaleString('en-US')} ${x.currency} → ${x.after.toLocaleString('en-US')}`).join('; ')}`, { changes: r.changes });
      return r;
    },
  },
  {
    name: 'setAccount',
    title: 'Open, correct or reconcile an account',
    description: 'Create an account or set its balance/status directly. Only for opening accounts, reconciliations and player-confirmed corrections (always with a reason); everyday money movement uses postTransaction.',
    kind: 'write',
    required: ['reason'],
    properties: {
      id: S('Account id (existing or new)'), name: S('Account name'), owner: S('Who owns it'),
      currency: S('e.g. cr, SOC, gp, t latinum'),
      kind: { type: 'string', enum: ['cash', 'term', 'reserve', 'receivable', 'liability', 'inventory', 'other'] },
      balance: { type: 'number', description: 'New balance' },
      status: S('e.g. verified, reference (last documented), unverified'),
      notes: S('Restrictions, terms, double-count warnings'),
      reason: S('Why (e.g. "Day 28 close reconciliation", "player correction")'),
    },
    run: async (a, { campaign: c, emit }) => {
      const reason = text(a.reason, 'reason', { required: true, max: 500 });
      const r = upsertAccount(c, a);
      emit(r.before ? 'correction' : 'money', `${r.before ? 'Account adjusted' : 'Account opened'}: ${r.after.name} ${r.before && r.before.balance !== r.after.balance ? `${r.before.balance.toLocaleString('en-US')} → ` : ''}${r.after.balance.toLocaleString('en-US')} ${r.after.currency} (${reason})`, { before: r.before, after: r.after, reason });
      return r.after;
    },
  },
  {
    name: 'setHolding',
    title: 'Record ownership / equity of a business or asset',
    description: 'Set who owns what share of a business, property or venture. Replaces the owners list for that entity; percentages may total less than 100 if the rest is unrecorded.',
    kind: 'write',
    required: ['entity', 'reason', 'resolvedBy'],
    properties: {
      entity: S('Business or asset name'),
      type: S('e.g. company, venture, mine, property, minority investment'),
      owners: { type: 'array', items: { type: 'object', required: ['owner'], properties: { owner: S('Owner'), pct: { type: 'number', description: 'Percent' }, basis: S('e.g. share of net distributable production') } } },
      notes: S('Terms, buy-down rights, unresolved points'),
      reason: S('Why it changed'),
      resolvedBy: resolvedByProp,
      rollSeq: I('Ledger # of the check that decided it (with resolvedBy roll)'),
      why: S('For no-opposition: why nobody resisted'),
    },
    run: async (a, { campaign: c, emit, store }) => {
      const reason = text(a.reason, 'reason', { required: true, max: 500 });
      const referee = [];
      const how = await resolveOutcome(c, a, store, 'ownership', referee);
      const r = setHolding(c, a);
      emit('deal', `Ownership ${r.before ? 'changed' : 'recorded'}: ${r.after.entity} — ${r.after.owners.map((o) => `${o.owner}${o.pct === null ? '' : ` ${o.pct}%`}`).join(', ')} (${reason})`, { before: r.before, after: r.after, ...how });
      return { ...r.after, ...how, ...(referee.length ? { referee } : {}) };
    },
  },
  {
    name: 'getFleet',
    title: 'Read the fleet register',
    description: 'Search the ship register (designation, name, owner, status, role, crew, Marines, notes). Filter with query (matches any field), owner or status.',
    kind: 'read',
    properties: {
      query: S('Text to match, e.g. "Mercy", "dreadnought", "MRC-2"'),
      owner: S('Owner filter, e.g. "Elias", "MRC"'),
      status: S('Status filter, e.g. "Operational", "Missing"'),
      limit: I('Default 50, max 400', { minimum: 1, maximum: 400 }),
    },
    run: async (a, { campaign: c }) => {
      const q = (v) => String(v ?? '').toLowerCase();
      let list = books(c).fleet;
      if (a.owner) list = list.filter((s) => q(s.owner).includes(q(a.owner)));
      if (a.status) list = list.filter((s) => q(s.status).includes(q(a.status)));
      if (a.query) list = list.filter((s) => Object.values(s).some((v) => q(v).includes(q(a.query))));
      const limit = int(a.limit, 'limit', { min: 1, max: 400 }) ?? 50;
      return { summary: fleetSummary(c), matches: list.length, ships: list.slice(0, limit) };
    },
  },
  {
    name: 'updateShip',
    title: 'Update or register a ship',
    description: 'Change a ship\'s status, owner, location, name, role, crew, Marines or notes the moment it changes (damage, capture, sale, renaming, refit). create: true registers a new hull (e.g. a capture or newly built ship).',
    kind: 'write',
    required: ['designation', 'reason'],
    properties: {
      designation: S('e.g. MRC-204, or a name for unnumbered ships'),
      create: B('Register a new hull'),
      name: S('Name'), owner: S('Owner'), relationship: S('e.g. MRC-owned, self-owned affiliate'), status: S('e.g. Operational, Damaged, Missing, Captured — title unresolved'),
      role: S('Role / class'), location: S('Where it is'), crew: I('Ship crew'), marines: I('Marines'), notes: S('Notes'),
      reason: S('What happened'),
    },
    run: async (a, { campaign: c, emit }) => {
      const reason = text(a.reason, 'reason', { required: true, max: 500 });
      const r = updateShip(c, a);
      const changed = Object.keys(a).filter((k) => !['campaignId', 'designation', 'create', 'reason'].includes(k));
      emit('fleet', `${r.before ? 'Ship updated' : 'Ship registered'}: ${r.after.designation}${r.after.name ? ` ${r.after.name}` : ''} — ${changed.map((k) => `${k}: ${a[k]}`).join('; ')} (${reason})`, { designation: r.after.designation, changes: Object.fromEntries(changed.map((k) => [k, a[k]])) });
      return r.after;
    },
  },
  {
    name: 'addThreat',
    title: 'Create a threat or opportunity clock',
    description: 'Give the world its own agenda: a faction, villain, disaster or opportunity with a goal and a clock (segments) that advances by dice whenever time passes (advanceTime) and when the heroes ignore or provoke it. When full it TRIGGERS and its stakes happen. Keep 2-4 active.',
    kind: 'write',
    required: ['name', 'goal', 'stakes'],
    properties: {
      name: S('e.g. "The Continuity Directorate covers its tracks"'),
      kind: { type: 'string', enum: ['threat', 'opportunity'] },
      goal: S('What it is trying to achieve, in one sentence'),
      stakes: S('What concretely happens if the clock fills'),
      steps: list('Visible escalation steps, one per segment, in order (omens the heroes can notice)'),
      segments: I('Clock size 2-12 (default 6)', { minimum: 2, maximum: 12 }),
      filled: I('Already-filled segments (default 0)', { minimum: 0, maximum: 11 }),
      pace: { type: 'string', enum: ['slow', 'steady', 'fast'], description: 'Chance to tick per day of in-game time: slow 1/6, steady 1/3, fast 1/2' },
      secret: B('Hidden from the player: ledger and GitHub show only that "a hidden threat advanced"'),
    },
    run: async (a, { campaign: c, emit }) => {
      const t = addThreat(c, a);
      emit('world', t.secret ? 'A hidden threat was set in motion' : `${t.kind === 'opportunity' ? 'Opportunity' : 'Threat'} in motion: ${t.name} (${t.filled}/${t.segments}, ${t.pace}) — stakes: ${t.stakes}`, { id: t.id });
      return t;
    },
  },
  {
    name: 'updateThreat',
    title: 'Advance, set back or resolve a threat',
    description: 'Tick a clock forward when the heroes ignore, provoke or fail against it (tick +1/+2), back when they successfully act against it (tick -1/-2), or mark it resolved/defused. Always give the in-fiction reason.',
    kind: 'write',
    required: ['threatId'],
    properties: {
      threatId: S('Threat id or exact name'),
      tick: I('Segments to add (negative to set back)', { minimum: -12, maximum: 12 }),
      reason: S('What happened in the fiction (required with tick)'),
      status: { type: 'string', enum: ['active', 'triggered', 'resolved', 'defused'] },
      name: S('Rename'), goal: S('Goal'), stakes: S('Stakes'),
      pace: { type: 'string', enum: ['slow', 'steady', 'fast'] },
      secret: B('Hidden from the player'),
    },
    run: async (a, { campaign: c, emit }) => {
      const r = updateThreat(c, a);
      const t = r.threat;
      const label = t.secret ? 'A hidden threat' : `"${t.name}"`;
      const what = r.change ? `${r.change.from}→${r.change.to}/${t.segments}${t.status === 'triggered' ? ' — TRIGGERED' : ''} (${t.secret ? 'reason recorded privately' : a.reason})` : `status ${t.status}`;
      emit('world', `${label} ${what}`, { id: t.id, status: t.status });
      return r;
    },
  },
  {
    name: 'recordEvent',
    title: 'Record a story event in the ledger',
    description: 'Permanently record a consequential non-dice outcome the moment it happens: decision, deal, money, discovery, scene outcome, XP-eligible milestone, canon fact or correction. Outcomes (deal, decision, discovery, milestone, scene) must state resolvedBy: how the outcome was decided. Anything another party had to agree to, or that could fail, is resolvedBy "roll" with the rollSeq of the check.',
    kind: 'write',
    required: ['type', 'summary'],
    properties: {
      type: { type: 'string', enum: ['scene', 'decision', 'deal', 'money', 'discovery', 'milestone', 'fact', 'correction', 'other'] },
      summary: S('One factual sentence: who did what, with exact names and numbers'),
      resolvedBy: resolvedByProp,
      rollSeq: I('Ledger # of the check/roll/combat event that decided it (from that tool\'s "ledger" field)'),
      why: S('For no-opposition: why nobody resisted and nothing could fail'),
      details: S('Optional extra facts (amounts, terms, conditions, what remains unresolved)'),
      participants: list('Characters involved (names or ids) — matters for later XP attribution'),
      xpEligible: B('True if this is an active achievement that may earn XP under the campaign rules'),
      amount: { type: 'number', description: 'Money involved, if any (positive received, negative spent)' },
      currency: S('Currency of amount, e.g. gp, SOC, credits'),
      unresolved: B('True if the outcome is still pending/unverified'),
    },
    run: async (a, { campaign: c, emit, store }) => {
      const type = text(a.type, 'type', { required: true, max: 20 });
      const summary = text(a.summary, 'summary', { required: true, max: 1000 });
      const data = {};
      const referee = [];
      if (OUTCOMES.has(type)) Object.assign(data, await resolveOutcome(c, a, store, type, referee));
      if (a.details) data.details = text(a.details, 'details', { max: 4000 });
      if (Array.isArray(a.participants)) data.participants = participants(a);
      if (a.xpEligible !== undefined) data.xpEligible = Boolean(a.xpEligible);
      if (a.amount !== undefined) {
        if (typeof a.amount !== 'number' || !Number.isFinite(a.amount)) throw bad('"amount" must be a number.');
        data.amount = a.amount;
        data.currency = text(a.currency, 'currency', { max: 20 }) ?? null;
      }
      if (a.unresolved !== undefined) data.unresolved = Boolean(a.unresolved);
      if (!(c.threats ?? []).some((t) => t.status === 'active')) referee.push('No active threats: the world is standing still. Propose 2-4 grounded threats/opportunities to the player and record them with addThreat.');
      emit(type, summary, data);
      return { recorded: true, type, summary, ...data, ...(referee.length ? { referee } : {}) };
    },
  },
  {
    name: 'advanceTime',
    title: 'Advance in-game time',
    description: 'The ONLY way in-game time passes. At most 7 days per call; it never passes an accounting close (run closeCycle first) and is frozen while a close is overdue. Every advance rolls the world turn: narrate what it returns before moving on. Scenes inside a day pass in hours.',
    kind: 'write',
    required: ['reason'],
    properties: {
      days: I('Whole days to advance (max 7)', { minimum: 0, maximum: 7 }),
      hours: I('Hours to advance (a scene or task inside the day)', { minimum: 0, maximum: 23 }),
      reason: S('What fills the time, e.g. "travel to Anubis", "long rest", "week 2 of the refit"'),
    },
    run: async (a, { campaign: c, emit }) => {
      if (!c.clock) throw bad('This campaign has no clock yet. Set it with setClock (player-confirmed).');
      const days = int(a.days, 'days', { min: 0, max: 3650 }) ?? 0;
      const hours = int(a.hours, 'hours', { min: 0, max: 23 }) ?? 0;
      if (!days && !hours) throw bad('Give days and/or hours to advance.');
      const reason = text(a.reason, 'reason', { required: true, max: 300 });
      const r = advance(c.clock, days, hours);
      emit('time', `Time advances ${days ? `${days} day(s)` : ''}${days && hours ? ' ' : ''}${hours ? `${hours} hour(s)` : ''} (${reason}): ${r.before} → ${r.after}`, { days, hours, reason, day: c.clock.day, hour: c.clock.hour });
      // The world moves while time passes: threat clocks roll, and a complication may arise.
      const w = worldTurn(c, r.periods);
      for (const t of w.ticks) {
        emit('world', t.secret ? `A hidden threat advanced (${t.from}→${t.to}/${t.of})${t.status === 'triggered' ? ' and is TRIGGERED' : ''}` : `${t.kind === 'opportunity' ? 'Opportunity' : 'Threat'} "${t.name}" advanced ${t.from}→${t.to}/${t.of}${t.status === 'triggered' ? ' — TRIGGERED' : ''}`, { id: t.id, from: t.from, to: t.to });
      }
      if (w.complication) emit('world', `Complication arises during the wait (d20 ${w.complication.d20} vs ${w.complication.needed}+)`, { d20: w.complication.d20 });
      const triggered = w.ticks.filter((t) => t.status === 'triggered');
      const cal = calendar(c.clock);
      return {
        clock: c.clock,
        calendar: cal,
        closeDue: Boolean(cal.nextClose && cal.day === cal.nextClose.day),
        ...(cal.nextClose && cal.day === cal.nextClose.day ? { closeNote: `Today is the cycle ${cal.nextClose.cycle} close. Post the recurring lines (getFinances) with postTransaction, then closeCycle, before any further time passes.` } : {}),
        world: {
          ...w,
          mustNarrate: w.ticks.length || w.complication
            ? 'The world moved. Before anything else, show the player the visible signs of each advanced threat (its next step), play out any TRIGGERED threat now, and run the complication if one arose. Secret threats show only their effects, never their names.'
            : 'Quiet period: nothing advanced. Still say what day and time it is now.',
          triggered: triggered.map((t) => ({ name: t.name, stakes: t.stakes })),
        },
      };
    },
  },
  {
    name: 'closeCycle',
    title: 'Close the accounting cycle',
    description: 'Formally close the current accounting cycle on or after its last day. First post each recurring line that actually happened with postTransaction; then call this with a summary. Time cannot pass beyond a close until it is done.',
    kind: 'write',
    required: ['summary'],
    properties: {
      cycle: I('Cycle number being closed (must be the next unclosed one)', { minimum: 1 }),
      summary: S('What was posted at this close and what remains unverified or held'),
    },
    run: async (a, { campaign: c, emit, store }) => {
      if (!c.clock) throw bad('This campaign has no clock yet.');
      const summary = text(a.summary, 'summary', { required: true, max: 3000 });
      const prev = (await store.getEvents(c.id, { types: ['close'], limit: 1, newestFirst: true }))[0];
      const money = await store.getEvents(c.id, { afterSeq: prev?.seq ?? 0, types: ['money'], limit: 200 });
      const closed = close(c.clock, int(a.cycle, 'cycle', { min: 1 }));
      emit('close', `Cycle ${closed} closed: ${summary}`, { cycle: closed, moneyPostingsSinceLastClose: money.length, clock: c.clock.label });
      const recurring = books(c).finances.recurring ?? [];
      return {
        closed,
        clock: c.clock,
        calendar: calendar(c.clock),
        moneyPostingsSinceLastClose: money.length,
        ...(recurring.length && !money.length ? { warning: 'No money was posted since the last close, but this campaign has recurring lines. If income/costs happened this cycle, post them now with postTransaction (reason: "Cycle N close: <line>") and record a correction event.' } : {}),
        recurringLines: recurring,
      };
    },
  },
  {
    name: 'setClock',
    title: 'Set or correct the campaign clock',
    description: 'Confirm or correct the clock only when the player explicitly says so. It cannot move time forward further than advanceTime could (max 7 days, never past an unclosed cycle); passing time always uses advanceTime. day counts days since Day 1 of cycle 1 and never wraps (Cycle 3, Day 16/28 = day 72). Always recorded with the reason.',
    kind: 'write',
    required: ['day', 'reason'],
    properties: {
      day: I('Day count since Day 1 of cycle 1 (does not wrap at the cycle length)', { minimum: 1 }),
      hour: I('Hour of day 0-23 (default: keep the current hour)', { minimum: 0, maximum: 23 }),
      cycleLength: I('Days per accounting cycle, e.g. 28'),
      closedThrough: I('Last cycle that has been formally closed (0 = none)', { minimum: 0 }),
      reason: S('Why, e.g. "player confirmed Day 3/28", "player ordered new cycle"'),
      verified: B('True when the player has confirmed this value'),
      note: S('Optional note shown with the clock'),
    },
    run: async (a, { campaign: c, emit }) => {
      const before = c.clock?.label ?? 'unset';
      const day = int(a.day, 'day', { required: true, min: 1, max: 100000 });
      const cycleLength = int(a.cycleLength, 'cycleLength', { min: 1, max: 1000 }) ?? c.clock?.cycleLength ?? null;
      const hour = int(a.hour, 'hour', { min: 0, max: 23 }) ?? c.clock?.hour ?? 8;
      if (c.clock && (day > c.clock.day || (day === c.clock.day && hour > (c.clock.hour ?? 0)))) {
        // Corrections forward are allowed only within the advanceTime limits, so setClock can never skip time.
        const probe = { ...c.clock, cycleLength };
        advance(probe, day - c.clock.day - (hour < (c.clock.hour ?? 0) ? 1 : 0), (hour - (c.clock.hour ?? 0) + 24) % 24);
      }
      c.clock = relabel({
        day,
        hour,
        cycleLength,
        closedThrough: int(a.closedThrough, 'closedThrough', { min: 0, max: 10000 }) ?? c.clock?.closedThrough ?? 0,
        verified: a.verified === undefined ? true : Boolean(a.verified),
        note: text(a.note, 'note', { max: 500 }) ?? null,
      });
      const reason = text(a.reason, 'reason', { required: true, max: 300 });
      emit('time', `Clock set: ${before} → ${c.clock.label}${c.clock.verified ? ' (verified)' : ' (UNVERIFIED)'} — ${reason}`, { ...c.clock, reason });
      return { clock: c.clock, calendar: calendar(c.clock) };
    },
  },
  {
    name: 'runActions',
    title: 'Run several actions in one call',
    description: 'Run up to 12 tool calls in order with ONE call, to stay under the per-reply tool-call limit: a whole combat round (combatAttack, adjustCombatant, nextTurn), all the postings of a cycle close, or a check followed by its recordEvent. Each step is a normal tool call (same arguments; campaignId is filled in). Stops at the first error and reports which step failed; earlier steps stay done.',
    kind: 'batch',
    required: ['steps'],
    properties: {
      steps: {
        type: 'array',
        description: 'Steps in order, e.g. [{"tool":"combatAttack","args":{"attackerId":"player","targetId":"foe_1","damageDice":"1d6"}},{"tool":"nextTurn","args":{}}]',
        items: { type: 'object', required: ['tool'], properties: { tool: S('Tool name'), args: { type: 'object', description: 'That tool\'s arguments (campaignId optional)' } } },
      },
    },
    run: async () => null,
  },
  {
    name: 'getHandoff',
    title: 'Load the exact live state to resume',
    description: 'Call at the start of every conversation (after getDmGuide) and whenever unsure. Exact clock, scene, every character\'s HP/XP/conditions, relationships with every recorded NPC/companion, combat, open threads, DM notes and the latest ledger events. Never resume from memory.',
    kind: 'read',
    properties: { recentEvents: I('How many recent ledger events to include (default 25)', { minimum: 0, maximum: 100 }) },
    run: async (a, { campaign: c, store }) => {
      const n = int(a.recentEvents, 'recentEvents', { min: 0, max: 100 }) ?? 25;
      const recent = n ? (await store.getEvents(c.id, { limit: n, newestFirst: true })).reverse() : [];
      const brief = (ch) => ch && ({
        id: ch.id ?? 'player', name: ch.name, level: ch.level, class: ch.class, hp: ch.hp, maxHp: ch.maxHp, tempHp: ch.tempHp,
        armorClass: ch.armorClass, xp: ch.xp, conditions: ch.conditions, dead: ch.dead,
        spellSlotsLeft: Object.fromEntries(Object.entries(ch.spellSlots ?? {}).map(([l, s]) => [l, `${s.max - s.used}/${s.max}`])),
      });
      const mirrorState = c.mirror?.repo ? await store.getMirrorState(c.id) : null;
      const ref = await refereeCheck(c, store);
      return {
        refereeBrief: `You are the referee. The player chooses what ${c.character?.name ?? 'their character'} attempts; dice and the NPCs decide what happens. Roll before narrating any uncertain or opposed outcome, let NPCs bargain and refuse, and keep the world moving with threat clocks and advanceTime.`,
        refereeCheck: ref,
        campaign: { id: c.id, name: c.name, location: c.location, scene: c.scene ?? null, clock: c.clock ?? null, calendar: calendar(c.clock), ledgerSeq: c.lastSeq ?? 0 },
        timeRule: 'State the day and time at the start of every scene. Time passes only via advanceTime (max 7 days a call); a cycle close must be done with closeCycle before time can pass it.',
        clockWarning: c.clock?.verified === false ? 'Clock is UNVERIFIED: ask the player to confirm it before any time-sensitive play, then setClock.' : undefined,
        characters: [brief(c.character), ...(c.party ?? []).map(brief)].filter(Boolean),
        combat: combatView(c),
        relationships: relationshipView(c),
        threats: threatView(c),
        ...(c.finances?.accounts?.length ? { finances: financeView(c, { full: false }), financeNote: 'Balances only; read getFinances before any money decision. Money moves only via postTransaction.' } : {}),
        ...(c.fleet?.length ? { fleet: fleetSummary(c) } : {}),
        openThreads: (c.quests ?? []).filter((q) => q.status === 'active').map((q) => ({ id: q.id, title: q.title, latest: q.progress.at(-1) ?? null })),
        dmNotes: c.notes,
        recentEvents: recent.map((e) => ({ seq: e.seq, at: e.at, type: e.type, summary: e.summary })),
        mirror: mirrorState ? { repo: c.mirror.repo, path: c.mirror.path, syncedThrough: mirrorState.lastSeq, lastSyncedAt: mirrorState.lastSyncedAt, lastError: mirrorState.lastError } : null,
      };
    },
  },
  {
    name: 'getLedger',
    title: 'Read the event ledger',
    description: 'Read numbered ledger events (oldest first) to check exactly what happened: e.g. all xp-eligible milestones, money, or everything since a given #.',
    kind: 'read',
    properties: {
      afterSeq: I('Only events after this number', { minimum: 0 }),
      beforeSeq: I('Only events before this number', { minimum: 1 }),
      limit: I('Default 50, max 200', { minimum: 1, maximum: 200 }),
      types: list('Filter by type, e.g. ["milestone","xp","money","decision"]'),
    },
    run: async (a, { campaign: c, store }) => {
      const events = await store.getEvents(c.id, {
        afterSeq: int(a.afterSeq, 'afterSeq', { min: 0 }) ?? 0,
        beforeSeq: int(a.beforeSeq, 'beforeSeq', { min: 1 }) ?? null,
        limit: int(a.limit, 'limit', { min: 1, max: 200 }) ?? 50,
        types: Array.isArray(a.types) ? a.types.map(String) : null,
      });
      return { ledgerSeq: c.lastSeq ?? 0, count: events.length, events };
    },
  },
  {
    name: 'checkpoint',
    title: 'Checkpoint: end of scene or session',
    description: 'Call at the end of every scene and before the conversation ends. Records the scene summary, updates the current scene, and immediately mirrors the ledger and live state to GitHub (if configured).',
    kind: 'write',
    required: ['summary'],
    properties: {
      summary: S('2-5 factual sentences: what happened in this scene, decisions made, what is unresolved'),
      scene: S('Where things stand now, for the next conversation to resume from'),
      location: S('Current location'),
    },
    after: async (a, { campaign, ctx }) => {
      if (!campaign.mirror?.repo) return { mirror: 'not configured' };
      const r = await syncCampaign(ctx.store, campaign.id, ctx.github);
      return { mirror: r };
    },
    run: async (a, { campaign: c, emit }) => {
      const summary = text(a.summary, 'summary', { required: true, max: 3000 });
      if (a.scene !== undefined) c.scene = text(a.scene, 'scene', { max: 1000 });
      if (a.location !== undefined) c.location = text(a.location, 'location', { max: 200 });
      emit('checkpoint', summary, { scene: c.scene ?? null, location: c.location ?? null, clock: c.clock?.label ?? null });
      return { checkpoint: true, summary, scene: c.scene ?? null };
    },
  },
];

const OUTCOMES = new Set(['deal', 'decision', 'discovery', 'milestone', 'scene']);
const participants = (a) => (Array.isArray(a.participants) ? a.participants.slice(0, 20).map((p) => text(p, 'participant', { required: true, max: 100 })) : []);

/** How the game has actually been refereed lately, so the DM can see (and correct) drift into pure narration. */
async function refereeCheck(c, store) {
  const recent = await store.getEvents(c.id, { limit: 60, newestFirst: true });
  const rolls = recent.filter((e) => ['check', 'roll', 'combat'].includes(e.type)).length;
  const outcomes = recent.filter((e) => OUTCOMES.has(e.type) || e.type === 'journal');
  const unrolled = outcomes.filter((e) => e.data?.resolvedBy !== 'roll').length;
  const threats = (c.threats ?? []).filter((t) => t.status === 'active' || t.status === 'triggered').length;
  const time = recent.filter((e) => e.type === 'time').length;
  const warnings = [];
  if (outcomes.length >= 3 && rolls === 0) warnings.push(`The last ${recent.length} ledger events contain ${outcomes.length} outcomes and ZERO dice rolls. You have been narrating, not refereeing. From now on every uncertain or opposed action is rolled before it is narrated.`);
  else if (unrolled > rolls) warnings.push(`${unrolled} recent outcomes were granted without a roll versus ${rolls} rolls. Roll more; let NPCs resist.`);
  if (!threats) warnings.push('No active threats or opportunities: the world is static. Before resuming play, propose 2-4 grounded in open threads and record them with addThreat once the player confirms.');
  const cal = calendar(c.clock);
  if (cal?.overdueCloses) warnings.push(`${cal.overdueCloses} accounting close(s) overdue (cycle ${cal.nextClose.cycle} ended on day ${cal.nextClose.day}; now ${cal.label}). Time is frozen until closeCycle: post that cycle's recurring lines that actually happened, then close it, one cycle at a time.`);
  if (!time && outcomes.length >= 5) warnings.push('No in-game time has passed in a long while. Negotiations, travel, construction and recruitment take time: use advanceTime so the world can move.');
  return { recentEvents: recent.length, rolls, outcomes: outcomes.length, outcomesWithoutRoll: unrolled, activeThreats: threats, warnings };
}


/** Validate how an outcome was decided. Real rolls are checked against the ledger. */
async function resolveOutcome(c, a, store, what, referee) {
  const how = a.resolvedBy;
  if (!RESOLUTIONS.includes(how)) {
    throw bad(`RETRY THIS CALL NOW (do not tell the player it failed): a "${what}" needs resolvedBy. Use "own-choice" if only the player character decided it (e.g. approving their own spending), "player-ruling" if the player stated it out of character, "no-opposition" plus why if nobody could resist, or "roll" plus rollSeq if another party had to agree or it could fail: in that case roll makeCheck first and pass its ledger #.`);
  }
  const out = { resolvedBy: how };
  if (how === 'roll') {
    const seq = int(a.rollSeq, 'rollSeq', { required: true, min: 1 });
    const [ev] = await store.getEvents(c.id, { afterSeq: seq - 1, limit: 1 });
    if (!ev || ev.seq !== seq || !['check', 'roll', 'combat'].includes(ev.type)) throw bad(`RETRY: ledger #${seq} is not a check, roll or combat event. Roll the check first (makeCheck), then pass its ledger #.`);
    if ((c.lastSeq ?? 0) - seq > 40) throw bad(`RETRY: ledger #${seq} is too old to have decided this. Roll for it now.`);
    out.rollSeq = seq;
    out.roll = ev.summary.slice(0, 200);
    world(c).world.rolled = (c.world.rolled ?? 0) + 1;
  } else {
    if (how === 'no-opposition') out.why = text(a.why, 'why', { required: true, max: 300 });
    world(c).world.unrolled = (c.world.unrolled ?? 0) + 1;
    if (how !== 'player-ruling' && (what === 'deal' || what === 'ownership' || participants(a).length > 1)) {
      referee.push('This outcome involved another party but no roll. NPCs with their own interests should counter-offer, demand terms or refuse, and an uncertain agreement needs a Persuasion/Deception/Insight check. Make the next one earn it.');
    }
  }
  return out;
}

const PER_CHARACTER = new Set(['updateCharacter', 'changeHp', 'rest', 'awardXp', 'levelUp', 'manageInventory', 'makeCheck']);
const characterId = S('Which character: "player" (default: the lead) or a party member id/name from getCampaign.party');

/** Tool definitions in MCP format. */
export function listTools() {
  return TOOLS.map((t) => {
    const needsCampaign = t.kind !== 'global';
    const perCharacter = PER_CHARACTER.has(t.name) ? { characterId } : {};
    const properties = needsCampaign ? { campaignId, ...perCharacter, ...t.properties } : t.properties;
    const required = [...(needsCampaign ? ['campaignId'] : []), ...(t.required ?? [])];
    return {
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
      annotations: {
        title: t.title,
        readOnlyHint: t.kind === 'read' || t.name === 'getDmGuide' || t.name === 'listCampaigns',
        destructiveHint: t.kind === 'destructive',
        idempotentHint: t.kind === 'read',
        openWorldHint: false,
      },
    };
  });
}

const MAX_ATTEMPTS = 8;
const MAX_STEPS = 12;
const NOT_BATCHABLE = new Set(['runActions', 'deleteCampaign', 'createCampaign', 'getDmGuide']);

/** runActions: several tool calls in one MCP call. Each step commits on its own, in order; stops at the first error. */
async function runBatch(a, ctx) {
  const campaign = text(a.campaignId, 'campaignId', { required: true, max: 40 });
  if (!Array.isArray(a.steps) || !a.steps.length) throw bad('"steps" must be a non-empty list of {tool, args}.');
  if (a.steps.length > MAX_STEPS) throw bad(`At most ${MAX_STEPS} steps per runActions call.`);
  const results = [];
  for (const [i, step] of a.steps.entries()) {
    const name = step?.tool;
    if (typeof name !== 'string' || NOT_BATCHABLE.has(name)) {
      results.push({ step: i + 1, tool: name ?? null, ok: false, error: `"${name}" cannot be used inside runActions.` });
      break;
    }
    const r = await callTool(name, { ...(step.args && typeof step.args === 'object' ? step.args : {}), campaignId: campaign }, ctx);
    results.push({ step: i + 1, tool: name, ...(r.ok ? { ok: true, result: r.data } : { ok: false, error: r.error }) });
    if (!r.ok) break;
  }
  const failed = results.find((x) => !x.ok);
  return { ok: true, data: { completed: results.filter((x) => x.ok).length, of: a.steps.length, ...(failed ? { stoppedAt: failed.step, error: failed.error, note: 'Steps before this one were applied. Fix the failing step and send only the remaining steps.' } : {}), results } };
}

/**
 * Run a tool. Returns { ok: true, data } or { ok: false, error }.
 * store: { list(), get(id), put(campaign), delete(id) } (all async).
 */
export async function callTool(name, args, { store, github = null }) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { ok: false, error: `Unknown tool "${name}".` };
  const a = args && typeof args === 'object' ? args : {};
  try {
    if (tool.kind === 'batch') return await runBatch(a, { store, github });
    if (tool.kind === 'global') return { ok: true, data: await tool.run(a, { store }) };
    const id = text(a.campaignId, 'campaignId', { required: true, max: 40 });
    // Load, run, save; if another action saved in between, reload and run again on the fresh state.
    // A losing attempt's result (including its dice) is discarded, so nothing is ever half-applied.
    for (let attempt = 1; ; attempt++) {
      const campaign = await store.get(id);
      if (!campaign) throw new HttpError(404, `No campaign "${id}". Use listCampaigns to find the right id.`);
      const rev = campaign.rev ?? 0;
      const events = [];
      const emit = (type, summary, data = null) => events.push({ type, summary: String(summary).slice(0, 2000), data });
      const data = await tool.run(a, { store, campaign, emit });
      if (tool.kind !== 'write') return { ok: true, data };
      campaign.updatedAt = now();
      try {
        const saved = await store.put(campaign, rev, events);
        campaign.lastSeq = saved?.lastSeq ?? campaign.lastSeq;
        const extra = tool.after ? await tool.after(a, { campaign, ctx: { store, github } }) : {};
        return { ok: true, data: { ...data, ...extra, ...(events.length ? { ledger: `recorded #${saved.lastSeq - events.length + 1}${events.length > 1 ? `–#${saved.lastSeq}` : ''}` } : {}) } };
      } catch (e) {
        if (e.conflict !== true) throw e;
        if (attempt >= MAX_ATTEMPTS) {
          throw new HttpError(409, 'The campaign is busy with other actions right now. Wait a moment and try again; nothing was changed.');
        }
        await new Promise((r) => setTimeout(r, Math.random() * 25 * attempt));
      }
    }
  } catch (e) {
    if (e instanceof HttpError) return { ok: false, error: e.message };
    console.error(`Tool ${name} failed:`, e);
    return { ok: false, error: 'Internal error while running the tool. Try again; if it keeps failing, tell the player.' };
  }
}
