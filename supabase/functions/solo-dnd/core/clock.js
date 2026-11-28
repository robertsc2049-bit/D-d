// The campaign calendar. clock.day counts days since Day 1 of cycle 1 (it never wraps), clock.hour is 0-23,
// clock.closedThrough is the last accounting cycle that was formally closed. Time can never run past the
// close day of the first unclosed cycle: the close has to happen first (closeCycle), so days cannot blur.
import { bad } from './game.js';

export const MAX_DAYS_PER_ADVANCE = 7;

const pad = (h) => `${String(h).padStart(2, '0')}:00`;
export const partOfDay = (h) => (h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night');

/** Derived calendar facts for a clock (works on old clocks without closedThrough). */
export function calendar(clock) {
  if (!clock) return null;
  const day = Math.max(1, clock.day ?? 1);
  const hour = clock.hour ?? 0;
  const L = clock.cycleLength ?? null;
  if (!L) return { day, hour, time: pad(hour), partOfDay: partOfDay(hour), label: `Day ${day}, ${pad(hour)}` };
  const closedThrough = clock.closedThrough ?? 0;
  const cycle = Math.ceil(day / L);
  const dayInCycle = day - (cycle - 1) * L;
  const closeDay = (closedThrough + 1) * L; // absolute day of the next close that must happen
  const overdueCloses = Math.max(0, cycle - 1 - closedThrough);
  return {
    day, hour, cycleLength: L, cycle, dayInCycle, closedThrough,
    time: pad(hour), partOfDay: partOfDay(hour),
    nextClose: { cycle: closedThrough + 1, day: closeDay, daysUntil: closeDay - day },
    overdueCloses,
    label: `Cycle ${cycle}, Day ${dayInCycle}/${L}, ${pad(hour)} (${partOfDay(hour)})`,
  };
}

export function relabel(clock) {
  clock.closedThrough = clock.closedThrough ?? 0;
  clock.label = calendar(clock).label;
  return clock;
}

/** Validate and apply an advance. Returns { before, after, days, hours, periods }. */
export function advance(clock, days, hours) {
  const cal = calendar(clock);
  if (cal.overdueCloses > 0) {
    throw bad(`Time is frozen: cycle ${cal.nextClose.cycle} ended on day ${cal.nextClose.day} and was never closed (now ${cal.label}). Run closeCycle for cycle ${cal.nextClose.cycle} first (post its recurring lines with postTransaction), then advance.`);
  }
  if (days > MAX_DAYS_PER_ADVANCE) {
    throw bad(`At most ${MAX_DAYS_PER_ADVANCE} days per advanceTime. Long projects pass week by week: advance up to ${MAX_DAYS_PER_ADVANCE} days, narrate what the world did in that week (threats, complication, progress, people), let the player react, then advance again.`);
  }
  const totalHours = cal.hour + hours;
  const newDay = cal.day + days + Math.floor(totalHours / 24);
  if (cal.nextClose && newDay > cal.nextClose.day) {
    throw bad(`That would pass the cycle ${cal.nextClose.cycle} close (day ${cal.nextClose.day}, ${cal.nextClose.daysUntil} day(s) from now). Advance at most ${cal.nextClose.daysUntil} day(s), run closeCycle, then continue.`);
  }
  const before = cal.label;
  clock.day = newDay;
  clock.hour = totalHours % 24;
  relabel(clock);
  return { before, after: clock.label, periods: days + Math.floor(hours / 8) };
}

export function close(clock, cycle) {
  const cal = calendar(clock);
  if (!cal?.cycleLength) throw bad('This clock has no accounting cycle (setClock cycleLength).');
  const due = cal.closedThrough + 1;
  if (cycle !== undefined && cycle !== due) throw bad(`The next cycle to close is cycle ${due}. Cycles close in order.`);
  if (cal.day < due * cal.cycleLength) throw bad(`Cycle ${due} closes on day ${due * cal.cycleLength} (Day ${cal.cycleLength}/${cal.cycleLength}); it is only ${cal.label}.`);
  clock.closedThrough = due;
  relabel(clock);
  return due;
}
