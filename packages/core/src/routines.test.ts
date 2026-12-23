import { describe, expect, it } from 'vitest';
import { holidaysFor } from './holidays';
import { readRoutine, routinesOn, routineText } from './routines';

const row = { title: 'Nachhilfe', arrive_at: '16:00:00', end_at: '17:00:00', weekdays: [3], trip_date: null, school_only: true };
const once = { title: 'Arzt', arrive_at: '09:00:00', end_at: null, weekdays: [], trip_date: '2026-12-23', school_only: false };
const list = [row, once].map(readRoutine);

describe('Routinen beim Planen', () => {
  it('nimmt Wochentag und Einzeltermin, früheste zuerst', () => {
    expect(routinesOn(list, '2026-12-16').map(routineText)).toEqual(['Nachhilfe 16:00 bis 17:00']);
    expect(routinesOn(list, '2026-12-23').map((r) => r.title)).toEqual(['Arzt', 'Nachhilfe']);
    expect(routinesOn(list, '2026-12-17')).toEqual([]);
  });
  it('beachtet Anfang, Ende und ausgelassene Tage einer Serie', () => {
    const series = [readRoutine({ ...row, starts_on: '2026-12-09', ends_on: '2026-12-23', skip_dates: ['2026-12-16'] })];
    expect(['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30'].map((d) => routinesOn(series, d).length)).toEqual([0, 1, 0, 1, 0]);
  });
  it('lässt Schul-Termine in den Ferien aus', () => {
    expect(routinesOn(list, '2026-12-23', holidaysFor('Hessen')).map((r) => r.title)).toEqual(['Arzt']);
  });
});
