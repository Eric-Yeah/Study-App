/**
 * Apps am Mac während der Fokusphase sperren: Einstellungen lesen und prüfen, aus dem Timer-Zustand ableiten, ob gerade
 * gesperrt ist, und entscheiden, ob ein laufendes Programm auf der Sperrliste steht. Die Mac-App (apps/mac-focus) bekommt
 * das Ergebnis von der Edge Function focus-state und rechnet nur noch mit ihrer Uhr weiter.
 * Importiert nichts, wird nach supabase/functions/_shared kopiert (npm run sync:shared). Die Zahlen kommen als Grenzen
 * von außen (CONFIG.focusBlock).
 */

export type FocusBlockLevel = 'soft' | 'strict';

export interface BlockedApp {
  /** Bundle-ID wie com.hnc.Discord, leer wenn nur der Name bekannt ist */
  id: string;
  name: string;
}

export interface FocusBlockSettings {
  enabled: boolean;
  level: FocusBlockLevel;
  waitSeconds: number;
  apps: BlockedApp[];
}

export interface FocusBlockLimits {
  maxApps: number;
  maxNameLength: number;
  waitSeconds: { default: number; min: number; max: number };
  neverBlock: readonly string[];
  maxFutureSkewMs: number;
  maxDurationMs: number;
}

export interface FocusBlockStatus {
  active: boolean;
  /** Ende der Fokusphase (ms seit 1970), nur bei active */
  until: number | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clean = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '';

/** Eine Bundle-ID besteht aus Buchstaben, Ziffern, Punkten, Bindestrichen und Unterstrichen. */
export function isBundleId(v: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{1,150}$/.test(v) && v.includes('.');
}

const norm = (s: string) => s.normalize('NFKC').trim().toLocaleLowerCase('de-DE').replace(/\.app$/, '').trim();

/** Standardeinstellungen: aus, sanfte Stufe, keine Apps. */
export function defaultFocusBlock(limits: Pick<FocusBlockLimits, 'waitSeconds'>): FocusBlockSettings {
  return { enabled: false, level: 'soft', waitSeconds: limits.waitSeconds.default, apps: [] };
}

/**
 * Gespeicherte Einstellungen sicher lesen. Kaputtes oder Fremdes wird verworfen, nie abgelehnt: Doppelte, leere Einträge,
 * Programme, die nie gesperrt werden dürfen, und alles über der Höchstzahl fallen weg.
 */
export function readFocusBlock(raw: unknown, limits: FocusBlockLimits): FocusBlockSettings {
  const base = defaultFocusBlock(limits);
  if (!isRecord(raw)) return base;
  const never = new Set(limits.neverBlock.map((s) => s.toLowerCase()));
  const apps: BlockedApp[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.apps)) {
    for (const a of raw.apps) {
      if (!isRecord(a)) continue;
      const rawId = clean(a.id, 160);
      const id = isBundleId(rawId) ? rawId : '';
      const name = clean(a.name, limits.maxNameLength) || (id ? id.split('.').pop() ?? '' : '');
      if (!id && !name) continue;
      if (id && never.has(id.toLowerCase())) continue;
      const key = id ? `id:${id.toLowerCase()}` : `n:${norm(name)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      apps.push({ id, name });
      if (apps.length >= limits.maxApps) break;
    }
  }
  const wait = num(raw.waitSeconds);
  return {
    enabled: raw.enabled === true,
    level: raw.level === 'strict' ? 'strict' : 'soft',
    waitSeconds: wait === null ? base.waitSeconds : Math.min(limits.waitSeconds.max, Math.max(limits.waitSeconds.min, Math.round(wait))),
    apps,
  };
}

/**
 * Ist gerade eine Fokusphase aktiv? Nur ein laufender Timer in der Phase "focus" sperrt. Pause, Ende, Kurze und Lange
 * Pause und alles Unlesbare sperren nicht. Ein Zustand, dessen Ende schon vorbei ist (zum Beispiel weil kein Gerät mehr
 * offen war), sperrt ebenfalls nicht: So bleibt die Sperre nie von selbst hängen.
 */
export function focusBlockStatus(timer: unknown, now: number, limits: Pick<FocusBlockLimits, 'maxFutureSkewMs' | 'maxDurationMs'>): FocusBlockStatus {
  const off: FocusBlockStatus = { active: false, until: null };
  if (!isRecord(timer) || timer.status !== 'running' || timer.phase !== 'focus') return off;
  const duration = num(timer.durationMs);
  const started = num(timer.startedAt);
  const elapsed = num(timer.elapsedMs) ?? 0;
  if (duration === null || duration <= 0 || duration > limits.maxDurationMs || started === null || elapsed < 0) return off;
  // Eine Startzeit in der Zukunft stammt von einer falschen Uhr: bis zur Toleranz wie "jetzt", darüber unlesbar
  if (started - now > limits.maxFutureSkewMs) return off;
  const since = Math.max(0, now - started);
  const remaining = duration - elapsed - since;
  if (remaining <= 0) return off;
  return { active: true, until: now + remaining };
}

/** Das Programm, das die Mac-App gerade sieht (Bundle-ID und Name wie im System). */
export interface RunningApp {
  id?: string | null;
  name?: string | null;
}

/**
 * Steht das Programm auf der Sperrliste? Mit Bundle-ID in der Liste zählt nur die Bundle-ID (ohne Groß- und
 * Kleinschreibung). Ohne Bundle-ID zählt der Name, auch ohne ".app", Groß- und Kleinschreibung und Akzente.
 * Programme aus neverBlock stehen nie auf der Liste, auch wenn jemand sie von Hand einträgt.
 */
export function matchesBlocked(app: RunningApp, list: readonly BlockedApp[], neverBlock: readonly string[]): boolean {
  const id = (app.id ?? '').trim().toLowerCase();
  if (id && neverBlock.some((n) => n.toLowerCase() === id)) return false;
  const name = norm(app.name ?? '');
  for (const b of list) {
    if (b.id) {
      if (id && b.id.toLowerCase() === id) return true;
    } else if (name && norm(b.name) === name) return true;
  }
  return false;
}

/** Zähler je Tag, den die Mac-App meldet: wie oft eine App verborgen und wie oft die Sperre umgangen wurde. */
export interface FocusBlockDay {
  date: string;
  hides: number;
  overrides: number;
}

export function readFocusBlockDay(raw: unknown, maxCount = 9999): FocusBlockDay | null {
  if (!isRecord(raw)) return null;
  const date = raw.date;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return null;
  const cut = (v: unknown) => {
    const n = num(v);
    return n === null ? 0 : Math.min(maxCount, Math.max(0, Math.round(n)));
  };
  return { date, hides: cut(raw.hides), overrides: cut(raw.overrides) };
}

/** Text zur Verbindung, den die Mac-App einfügt: Adresse der Function und Code, getrennt durch einen senkrechten Strich. */
export function connectionText(functionUrl: string, token: string): string {
  return `${functionUrl.replace(/\/+$/, '')}|${token}`;
}

export function parseConnectionText(text: string): { url: string; token: string } | null {
  const parts = text.trim().split('|');
  if (parts.length !== 2) return null;
  const [url, token] = parts.map((p) => p.trim());
  if (!/^https:\/\/[^\s/]+\/.+/.test(url) || token.length < 20 || token.length > 200 || /\s/.test(token)) return null;
  return { url, token };
}
