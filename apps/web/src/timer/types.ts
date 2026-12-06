export type TimerPhase = 'focus' | 'shortBreak' | 'longBreak';

/** Welche Pause nach der Konzentrationsphase kommt. Wählt der Nutzer selbst, es gibt keine Automatik. */
export type BreakKind = 'short' | 'long';

/** Wird als JSON in der Tabelle timer_state (Supabase) gespeichert. */
export interface TimerState {
  status: 'idle' | 'running' | 'paused';
  phase: TimerPhase;
  subjectId: string | null;
  durationMs: number;
  startedAt: number | null; // Zeitpunkt des letzten Starts oder Fortsetzens
  elapsedMs: number; // bis zum letzten Pausieren angesammelte Zeit
  completedFocus: number;
  /** Gewählte Pause nach dieser Konzentrationsphase. Fehlt sie (ältere Stände), gilt kurz. Nach jeder Pause wieder kurz. */
  nextBreak?: BreakKind;
  updatedAt: number;
  deviceId: string;
  /** Kennung dieser Phase (bleibt bei Pause und Fortsetzen gleich). Damit speichern alle Geräte dieselbe Session unter derselben ID, ohne sie doppelt zu zählen. Ältere Stände haben sie nicht. */
  runId?: string | null;
}

export const PHASE_LABELS: Record<TimerPhase, string> = {
  focus: 'Konzentrationsphase',
  shortBreak: 'Kurze Pause',
  longBreak: 'Lange Pause',
};
