/**
 * Schulferien: was sind gerade oder als Nächstes für Ferien, wie lange noch. Die Termine stehen in CONFIG.holidays.
 * Während der Ferien gibt es keinen Unterricht (siehe Timetable.holidays in lanisPlans.ts).
 */
import { CONFIG } from './config';

export type HolidayKind = 'herbst' | 'weihnachten' | 'ostern' | 'sommer';

export interface Holiday {
  kind: HolidayKind;
  /** Erster Ferientag, YYYY-MM-DD */
  from: string;
  /** Letzter Ferientag, YYYY-MM-DD */
  to: string;
}

export const HOLIDAY_NAMES: Record<HolidayKind, string> = {
  herbst: 'Herbstferien',
  weihnachten: 'Weihnachtsferien',
  ostern: 'Osterferien',
  sommer: 'Sommerferien',
};

const DAY_MS = 86_400_000;
const daysFrom = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);

/** Alle bekannten Ferien eines Bundeslands, früheste zuerst. Für andere Länder leer. */
export function holidaysFor(federalState: string | null | undefined): readonly Holiday[] {
  const states: Record<string, readonly Holiday[]> = CONFIG.holidays.states;
  return (federalState && states[federalState]) || [];
}

export function holidayOn(list: readonly Holiday[], iso: string): Holiday | null {
  return list.find((h) => h.from <= iso && iso <= h.to) ?? null;
}

/** Ferien, die noch nicht vorbei sind, die laufenden zuerst. */
export function upcomingHolidays(list: readonly Holiday[], today: string, count: number = CONFIG.holidays.listed): Holiday[] {
  return list.filter((h) => h.to >= today).slice(0, count);
}

/** Dauer in Kalendertagen, erster und letzter Tag zählen mit. */
export function holidayDays(h: Holiday): number {
  return daysFrom(h.from, h.to) + 1;
}

export interface HolidayTiming {
  /** Läuft gerade */
  running: boolean;
  /** Tage bis zum ersten Ferientag (0, wenn sie laufen) */
  startsIn: number;
  /** Ferientage ab heute einschließlich (nur wenn sie laufen, sonst die ganze Dauer) */
  daysLeft: number;
}

export function holidayTiming(h: Holiday, today: string): HolidayTiming {
  const running = h.from <= today && today <= h.to;
  return { running, startsIn: Math.max(0, daysFrom(today, h.from)), daysLeft: running ? daysFrom(today, h.to) + 1 : holidayDays(h) };
}
