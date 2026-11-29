import { describe, expect, it } from 'vitest';
import { cronOf, DEFAULT_RULE, describeCron, laterChoices, toLocalInput, type RepeatRule } from '../web/src/run-when.js';

const rule = (r: Partial<RepeatRule>): RepeatRule => ({ ...DEFAULT_RULE, ...r });

describe('choosing a repeat without writing cron', () => {
  it('turns each choice into its cron expression', () => {
    expect(cronOf(rule({ every: 'hourly', time: '00:15' }))).toBe('15 * * * *');
    expect(cronOf(rule({ every: 'daily', time: '07:30' }))).toBe('30 7 * * *');
    expect(cronOf(rule({ every: 'weekdays', time: '09:00' }))).toBe('0 9 * * 1-5');
    expect(cronOf(rule({ every: 'weekly', time: '18:05', weekday: 5 }))).toBe('5 18 * * 5');
    expect(cronOf(rule({ every: 'monthly', time: '06:00', day: 28 }))).toBe('0 6 28 * *');
    expect(cronOf(rule({ every: 'custom', cron: '  */30 8-17 * * 1-5 ' }))).toBe('*/30 8-17 * * 1-5');
  });

  it('says what is wrong in words', () => {
    expect(() => cronOf(rule({ every: 'daily', time: '25:00' }))).toThrow('Pick a time like 09:00.');
    expect(() => cronOf(rule({ every: 'daily', time: '' }))).toThrow('Pick a time like 09:00.');
    expect(() => cronOf(rule({ every: 'monthly', day: 31 }))).toThrow('Pick a day from 1 to 28.');
  });

  it('reads the offered repeats back in words, and leaves other expressions as they are', () => {
    for (const r of [rule({ every: 'hourly', time: '00:05' }), rule({ every: 'daily' }), rule({ every: 'weekdays' }), rule({ every: 'weekly', weekday: 0 }), rule({ every: 'monthly', day: 2 })]) {
      expect(describeCron(cronOf(r))).not.toBeNull();
    }
    expect(describeCron('5 * * * *')).toBe('Every hour at :05');
    expect(describeCron('30 7 * * *')).toBe('Every day at 07:30');
    expect(describeCron('0 9 * * 1-5')).toBe('Every weekday at 09:00');
    expect(describeCron('0 18 * * 5')).toBe('Every Friday at 18:00');
    expect(describeCron('0 6 1 * *')).toBe('On the 1st of every month at 06:00');
    expect(describeCron('0 6 22 * *')).toBe('On the 22nd of every month at 06:00');
    expect(describeCron('0 6 11 * *')).toBe('On the 11th of every month at 06:00');
    expect(describeCron('*/30 8-17 * * 1-5')).toBeNull();
    expect(describeCron('0 9 * 1 *')).toBeNull();
    expect(describeCron(null)).toBeNull();
  });
});

describe('once, a bit later', () => {
  it('offers moments ahead, tonight only while it is still hours away, and next Monday', () => {
    const monMorning = new Date(2026, 10, 30, 8, 12, 40); // Monday 30 Nov, 08:12:40 local
    const c = laterChoices(monMorning);
    expect(c.map((x) => x.label)).toEqual(['In 1 hour', 'In 3 hours', 'Tonight at 21:00', 'Tomorrow at 09:00', 'Next Monday at 09:00']);
    expect(toLocalInput(c[0]!.at)).toBe('2026-11-30T09:12');
    expect(toLocalInput(c[2]!.at)).toBe('2026-11-30T21:00');
    expect(toLocalInput(c[3]!.at)).toBe('2026-12-01T09:00');
    expect(toLocalInput(c[4]!.at)).toBe('2026-12-07T09:00'); // a week on, not today
    for (const x of c) expect(x.at.getTime()).toBeGreaterThan(monMorning.getTime());

    const satEvening = laterChoices(new Date(2026, 10, 28, 19, 0)); // Saturday 19:00
    expect(satEvening.map((x) => x.label)).not.toContain('Tonight at 21:00');
    expect(toLocalInput(satEvening.at(-1)!.at)).toBe('2026-11-30T09:00');
  });
});
