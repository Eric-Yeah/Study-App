import { readRoutine, type Routine, type RoutineRow } from '@study/core';
import { useEffect, useState } from 'react';
import { supabase } from './supabase';

/**
 * Feste Termine aus der Daily App (nur Name und Zeiten). Nur das Konto der Daily App hat welche; ohne Zugriff, ohne Daily
 * oder ohne Netz bleibt die Liste leer, der Plan funktioniert dann wie ohne Termine.
 */
export function useRoutines(): Routine[] {
  const [list, setList] = useState<Routine[]>([]);
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await supabase?.schema('daily').from('trips').select('title,arrive_at,end_at,weekdays,trip_date,school_only,starts_on,ends_on,skip_dates');
        if (alive && res && !res.error) setList((res.data as RoutineRow[]).map(readRoutine));
      } catch {
        /* keine Daily App: ohne Termine planen */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  return list;
}
