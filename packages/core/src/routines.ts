/**
 * Feste Termine aus der Daily App (Tabelle daily.trips, nur Name und Zeiten, nie Adressen): an welchen Tagen sie beim Planen
 * zu berücksichtigen sind. Termine, die zur Schule gehören, fallen wöchentlich in den Ferien aus.
 */
import { holidayOn, type Holiday } from './holidays';

export interface Routine {
  title: string;
  from: string; // "17:00"
  to: string | null;
  /** 1 = Montag; leer bei einem einzelnen Tag */
  weekdays: number[];
  date: string | null;
  schoolOnly: boolean;
  /** Serien aus dem Apple Kalender: erster und letzter Tag, ausgelassene Tage */
  startsOn: string | null;
  endsOn: string | null;
  skip: string[];
}

export interface RoutineRow {
  title: string;
  arrive_at: string;
  end_at: string | null;
  weekdays: number[];
  trip_date: string | null;
  school_only: boolean;
  starts_on?: string | null;
  ends_on?: string | null;
  skip_dates?: string[] | null;
}

export const readRoutine = (r: RoutineRow): Routine => ({
  title: r.title,
  from: r.arrive_at.slice(0, 5),
  to: r.end_at?.slice(0, 5) ?? null,
  weekdays: r.weekdays ?? [],
  date: r.trip_date,
  schoolOnly: r.school_only === true,
  startsOn: r.starts_on ?? null,
  endsOn: r.ends_on ?? null,
  skip: r.skip_dates ?? [],
});

/** Die Termine eines Tages, früheste zuerst. */
export function routinesOn(list: readonly Routine[], iso: string, holidays: readonly Holiday[] = []): Routine[] {
  const weekday = ((new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const free = holidayOn(holidays, iso) !== null;
  return list
    .filter((r) => {
      if (r.date) return r.date === iso;
      if ((r.startsOn && iso < r.startsOn) || (r.endsOn && iso > r.endsOn) || r.skip.includes(iso)) return false;
      return r.weekdays.includes(weekday) && !(r.schoolOnly && free);
    })
    .sort((a, b) => a.from.localeCompare(b.from));
}

/** "Fußball 18:30–20:00" */
export const routineText = (r: Routine): string => `${r.title} ${r.from}${r.to ? ` bis ${r.to}` : ''}`;
