/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONFIG } from './config';
import { currentFreeSlot } from './daily';
import { holidayDays, holidayOn, holidaysFor, holidayTiming, upcomingHolidays } from './holidays';
import { dueDateFor } from './homework';
import { lessonsOn, type Timetable } from './lanisPlans';

const hessen = holidaysFor('Hessen');

describe('Schulferien', () => {
  it('Termine sind echte Daten, aufsteigend und ohne Überschneidung', () => {
    for (const list of Object.values(CONFIG.holidays.states)) {
      list.forEach((h, i) => {
        for (const d of [h.from, h.to]) expect(new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10)).toBe(d);
        expect(h.from <= h.to).toBe(true);
        if (i > 0) expect(list[i - 1].to < h.from).toBe(true);
      });
    }
  });

  it('kennt nur Hessen', () => {
    expect(hessen.length).toBeGreaterThan(10);
    expect(holidaysFor('Bayern')).toEqual([]);
    expect(holidaysFor(null)).toEqual([]);
  });

  it('die Tabelle school_holidays (für die Daily App) hat dieselben Termine', () => {
    const dir = new URL('../../../supabase/migrations/', import.meta.url);
    const sql = readdirSync(dir).sort().map((f) => readFileSync(new URL(f, dir), 'utf8')).join('\n');
    const rows = [...sql.matchAll(/\('([\wäöüÄÖÜ-]+)', '(herbst|weihnachten|ostern|sommer)', '([\d-]+)', '([\d-]+)'\)/g)].map((m) => `${m[1]} ${m[2]} ${m[3]} ${m[4]}`);
    const config = Object.entries(CONFIG.holidays.states).flatMap(([state, list]) => list.map((h) => `${state} ${h.kind} ${h.from} ${h.to}`));
    expect(rows.sort()).toEqual(config.sort());
  });

  it('erster und letzter Tag zählen mit', () => {
    expect(holidayOn(hessen, '2026-12-22')).toBeNull();
    expect(holidayOn(hessen, '2026-12-23')?.kind).toBe('weihnachten');
    expect(holidayOn(hessen, '2027-01-12')?.kind).toBe('weihnachten');
    expect(holidayOn(hessen, '2027-01-13')).toBeNull();
    expect(holidayDays(holidayOn(hessen, '2026-12-23')!)).toBe(21);
  });

  it('nennt die laufenden und die nächsten Ferien mit Countdown', () => {
    const [now, next] = upcomingHolidays(hessen, '2026-12-23');
    expect(now.kind).toBe('weihnachten');
    expect(next.kind).toBe('ostern');
    expect(holidayTiming(now, '2027-01-12')).toEqual({ running: true, startsIn: 0, daysLeft: 1 });
    expect(holidayTiming(next, '2027-03-20')).toEqual({ running: false, startsIn: 2, daysLeft: 12 });
  });
});

describe('Stundenplan in den Ferien', () => {
  // Jeden Schultag erste und dritte Stunde, dazwischen eine Freistunde
  const lessons = [0, 1, 2, 3, 4].flatMap((weekday) =>
    [1, 3].map((period) => ({ weekday, period, span: 1, start: period === 1 ? '08:00' : '09:55', end: period === 1 ? '08:45' : '10:40', course: 'M_LK', abbr: 'M', isAdvanced: true, room: '', teacher: '' })),
  );
  const tt: Timetable = {
    validFrom: null,
    periods: [1, 2, 3].map((period) => ({ period, start: ['08:00', '08:50', '09:55'][period - 1], end: ['08:45', '09:35', '10:40'][period - 1] })),
    lessons,
    holidays: hessen,
  };
  const subjects = [{ id: 'm', name: 'M' }];

  it('hat keinen Unterricht und keine Freistunden', () => {
    expect(lessonsOn(tt, '2026-12-22').length).toBe(2);
    expect(lessonsOn(tt, '2026-12-23')).toEqual([]);
    expect(currentFreeSlot(tt, '2026-12-22', '08:55')).not.toBeNull();
    expect(currentFreeSlot(tt, '2026-12-23', '08:55')).toBeNull();
  });

  it('legt Hausaufgaben hinter die Ferien, auch hinter sechs Wochen Sommerferien', () => {
    expect(dueDateFor('2026-12-22', 'm', tt, subjects)).toBe('2027-01-13');
    expect(dueDateFor('2027-06-25', 'm', tt, subjects)).toBe('2027-08-09');
    expect(dueDateFor('2027-06-25', null, tt, subjects)).toBe('2027-08-09');
  });
});
