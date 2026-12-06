import { useEffect, useRef, useState } from 'react';
import { useUserId } from '../lib/auth';
import { supabase } from '../lib/supabase';
import { suggestionFor } from '../state/selectors';
import { useStore } from '../state/store';

const DELAY_MS = 5_000; // nach der letzten Änderung warten
const REFRESH_MS = 30 * 60_000; // und regelmäßig prüfen (Tageswechsel)
const FORCE_MS = 12 * 60 * 60_000; // spätestens so oft neu schreiben, auch ohne Änderung
export const CLAUDE_LINKS_CHANGED = 'claude-links-changed';

/**
 * Hält den Vorschlag der App für Claude aktuell (Tabelle claude_suggestions: Priorität, Gesamtzeit, Vorlauf, Tagesverteilung), solange
 * mindestens eine Claude-Verbindung besteht. Zeigt nichts an. Claude liest den Vorschlag nur auf Wunsch, der Plan selbst kommt von Claude.
 */
export function ClaudeSync() {
  const { state } = useStore();
  const userId = useUserId();
  const [linked, setLinked] = useState(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const last = useRef({ key: '', at: 0 });
  const busy = useRef(false);

  // Gibt es eine Verbindung? Beim Start, beim Zurückkehren und nach dem Anlegen oder Trennen in den Einstellungen.
  useEffect(() => {
    let alive = true;
    const check = async () => {
      const { data, error } = await supabase.from('claude_links').select('id').limit(1);
      if (alive) setLinked(!error && (data?.length ?? 0) > 0);
    };
    void check();
    const onShow = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener(CLAUDE_LINKS_CHANGED, check);
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener(CLAUDE_LINKS_CHANGED, check);
    };
  }, []);

  const run = useRef(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const s = stateRef.current;
      if (!s.onboarded) return;
      const suggestion = suggestionFor(s, new Date());
      // Zeitstempel zählt nicht für den Vergleich, sonst würde jede Prüfung neu schreiben
      const key = JSON.stringify({ ...suggestion, computedAt: '' });
      const now = Date.now();
      if (key === last.current.key && now - last.current.at < FORCE_MS) return;
      const { error } = await supabase
        .from('claude_suggestions')
        .upsert({ user_id: userId, data: suggestion, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
      if (error) throw new Error(error.message);
      last.current = { key, at: now };
    } catch (e) {
      console.warn('Claude-Vorschlag:', e instanceof Error ? e.message : e);
    } finally {
      busy.current = false;
    }
  });

  // Nach Änderungen an dem, woraus der Vorschlag entsteht
  useEffect(() => {
    if (!linked) return;
    const t = window.setTimeout(() => void run.current(), DELAY_MS);
    return () => window.clearTimeout(t);
  }, [linked, state.exams, state.subjects, state.sessions, state.plan, state.dayOverrides, state.events, state.study, state.profile]);

  useEffect(() => {
    if (!linked) return;
    const id = window.setInterval(() => void run.current(), REFRESH_MS);
    const onShow = () => {
      if (document.visibilityState === 'visible') void run.current();
    };
    document.addEventListener('visibilitychange', onShow);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [linked]);

  return null;
}
