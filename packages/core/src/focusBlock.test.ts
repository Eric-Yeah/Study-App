import { describe, expect, it } from 'vitest';
import { CONFIG } from './config';
import {
  connectionText,
  defaultFocusBlock,
  focusBlockStatus,
  isBundleId,
  matchesBlocked,
  parseConnectionText,
  readFocusBlock,
  readFocusBlockDay,
} from './focusBlock';

const L = CONFIG.focusBlock;
const NOW = Date.parse('2026-11-28T10:00:00Z');
const MIN = 60_000;
const running = (o: Record<string, unknown> = {}) => ({
  status: 'running',
  phase: 'focus',
  durationMs: 25 * MIN,
  startedAt: NOW - 5 * MIN,
  elapsedMs: 0,
  ...o,
});

describe('Einstellungen lesen', () => {
  it('liefert bei Unbrauchbarem die Standardwerte (aus, sanft, keine Apps)', () => {
    for (const raw of [null, undefined, 'x', 5, [], {}]) {
      expect(readFocusBlock(raw, L)).toEqual(defaultFocusBlock(L));
    }
    expect(defaultFocusBlock(L)).toEqual({ enabled: false, level: 'soft', waitSeconds: L.waitSeconds.default, apps: [] });
  });

  it('übernimmt gültige Einstellungen und begrenzt die Wartezeit', () => {
    const r = readFocusBlock({ enabled: true, level: 'strict', waitSeconds: 45.4, apps: [{ id: 'com.hnc.Discord', name: 'Discord' }] }, L);
    expect(r).toEqual({ enabled: true, level: 'strict', waitSeconds: 45, apps: [{ id: 'com.hnc.Discord', name: 'Discord' }] });
    expect(readFocusBlock({ waitSeconds: 1 }, L).waitSeconds).toBe(L.waitSeconds.min);
    expect(readFocusBlock({ waitSeconds: 99999 }, L).waitSeconds).toBe(L.waitSeconds.max);
    expect(readFocusBlock({ waitSeconds: 'viel' }, L).waitSeconds).toBe(L.waitSeconds.default);
  });

  it('nur true schaltet ein, nur "strict" ist streng', () => {
    expect(readFocusBlock({ enabled: 'true' }, L).enabled).toBe(false);
    expect(readFocusBlock({ enabled: 1 }, L).enabled).toBe(false);
    expect(readFocusBlock({ level: 'hart' }, L).level).toBe('soft');
  });

  it('wirft Doppelte, Leere, Kaputte und nie sperrbare Programme raus', () => {
    const r = readFocusBlock(
      {
        apps: [
          { id: 'com.hnc.Discord', name: 'Discord' },
          { id: 'COM.HNC.DISCORD', name: 'noch mal' },
          { id: '', name: '  Steam ' },
          { id: '', name: 'steam.app' },
          { id: '', name: '' },
          { id: 'kein id!', name: '' },
          null,
          'x',
          { id: 'com.apple.finder', name: 'Finder' },
          { id: 'de.study.focus', name: 'Study Focus' },
          { id: 'com.apple.Terminal', name: 'Terminal' },
        ],
      },
      L,
    );
    expect(r.apps).toEqual([
      { id: 'com.hnc.Discord', name: 'Discord' },
      { id: '', name: 'Steam' },
    ]);
  });

  it('nimmt den Namen aus der Bundle-ID, wenn er fehlt, und kürzt lange Namen', () => {
    expect(readFocusBlock({ apps: [{ id: 'com.spotify.client' }] }, L).apps).toEqual([{ id: 'com.spotify.client', name: 'client' }]);
    expect(readFocusBlock({ apps: [{ name: 'x'.repeat(500) }] }, L).apps[0].name).toHaveLength(L.maxNameLength);
  });

  it('entfernt Steuerzeichen aus Namen und begrenzt die Zahl der Apps', () => {
    expect(readFocusBlock({ apps: [{ name: 'Dis\ncord\u0000' }] }, L).apps[0].name).toBe('Discord');
    const many = Array.from({ length: 200 }, (_, i) => ({ id: '', name: `App ${i}` }));
    expect(readFocusBlock({ apps: many }, L).apps).toHaveLength(L.maxApps);
  });

  it('erkennt Bundle-IDs', () => {
    expect(isBundleId('com.hnc.Discord')).toBe(true);
    expect(isBundleId('org.whispersystems.signal-desktop')).toBe(true);
    expect(isBundleId('Discord')).toBe(false);
    expect(isBundleId('a b.c')).toBe(false);
    expect(isBundleId('')).toBe(false);
  });

  it('die Vorschläge sind gültig und sperren nichts, was nie gesperrt werden darf', () => {
    const r = readFocusBlock({ apps: L.presets }, L);
    expect(r.apps).toHaveLength(L.presets.length);
    for (const p of L.presets) expect(L.neverBlock.map((n) => n.toLowerCase())).not.toContain(p.id.toLowerCase());
    // Browser fehlen mit Absicht
    expect(L.presets.some((p) => /safari|chrome|firefox/i.test(p.name + p.id))).toBe(false);
  });
});

describe('Ist gerade gesperrt?', () => {
  it('ein laufender Fokus-Timer sperrt bis zu seinem Ende', () => {
    const s = focusBlockStatus(running(), NOW, L);
    expect(s).toEqual({ active: true, until: NOW + 20 * MIN });
  });

  it('rechnet die vor einer Pause gelaufene Zeit ein', () => {
    const s = focusBlockStatus(running({ startedAt: NOW - 2 * MIN, elapsedMs: 10 * MIN }), NOW, L);
    expect(s).toEqual({ active: true, until: NOW + 13 * MIN });
  });

  it('pausiert, im Leerlauf und in den Pausen wird nicht gesperrt', () => {
    expect(focusBlockStatus(running({ status: 'paused' }), NOW, L).active).toBe(false);
    expect(focusBlockStatus(running({ status: 'idle' }), NOW, L).active).toBe(false);
    expect(focusBlockStatus(running({ phase: 'shortBreak' }), NOW, L).active).toBe(false);
    expect(focusBlockStatus(running({ phase: 'longBreak' }), NOW, L).active).toBe(false);
  });

  it('ein abgelaufener Zustand sperrt nicht mehr (kein Gerät hat das Ende gespeichert)', () => {
    expect(focusBlockStatus(running({ startedAt: NOW - 25 * MIN }), NOW, L).active).toBe(false);
    expect(focusBlockStatus(running({ startedAt: NOW - 3 * 60 * MIN }), NOW, L).active).toBe(false);
    expect(focusBlockStatus(running({ startedAt: NOW - 20 * MIN, elapsedMs: 6 * MIN }), NOW, L).active).toBe(false);
  });

  it('Unlesbares sperrt nie', () => {
    for (const t of [null, undefined, 'running', 7, [], {}, running({ durationMs: 0 }), running({ durationMs: -5 }), running({ durationMs: 'x' }), running({ startedAt: null }), running({ startedAt: 'jetzt' }), running({ durationMs: L.maxDurationMs + 1 }), running({ elapsedMs: -1 }), running({ durationMs: NaN })]) {
      expect(focusBlockStatus(t, NOW, L).active, JSON.stringify(t)).toBe(false);
    }
  });

  it('eine Startzeit knapp in der Zukunft (leicht falsche Uhr) zählt wie jetzt, weit in der Zukunft nicht', () => {
    expect(focusBlockStatus(running({ startedAt: NOW + 2 * MIN }), NOW, L)).toEqual({ active: true, until: NOW + 25 * MIN });
    expect(focusBlockStatus(running({ startedAt: NOW + 10 * MIN }), NOW, L).active).toBe(false);
  });

  it('ohne elapsedMs (ältere Stände) wird mit 0 gerechnet', () => {
    const t = running();
    delete (t as Record<string, unknown>).elapsedMs;
    expect(focusBlockStatus(t, NOW, L)).toEqual({ active: true, until: NOW + 20 * MIN });
  });
});

describe('Steht das Programm auf der Liste?', () => {
  const list = [
    { id: 'com.hnc.Discord', name: 'Discord' },
    { id: '', name: 'Steam' },
    { id: '', name: 'Épic Games' },
  ];
  const hit = (app: { id?: string | null; name?: string | null }) => matchesBlocked(app, list, L.neverBlock);

  it('Bundle-ID in der Liste: nur die ID zählt, ohne Groß- und Kleinschreibung', () => {
    expect(hit({ id: 'com.hnc.Discord', name: 'egal' })).toBe(true);
    expect(hit({ id: 'COM.HNC.DISCORD', name: null })).toBe(true);
    // gleicher Name, andere ID: nicht gesperrt (ein anderes Programm)
    expect(hit({ id: 'com.other.discord', name: 'Discord' })).toBe(false);
    expect(hit({ id: null, name: 'Discord' })).toBe(false);
  });

  it('ohne Bundle-ID in der Liste zählt der Name, auch ohne .app, Groß- und Kleinschreibung und Akzente', () => {
    expect(hit({ id: 'com.valvesoftware.steam', name: 'Steam' })).toBe(true);
    expect(hit({ id: null, name: 'steam.app' })).toBe(true);
    expect(hit({ id: null, name: ' STEAM ' })).toBe(true);
    expect(hit({ id: null, name: ' Steam.app ' })).toBe(true);
    expect(hit({ id: null, name: 'Steamy' })).toBe(false);
    expect(hit({ id: null, name: 'Epic Games' })).toBe(false); // ohne Akzent ist es ein anderer Name
    expect(hit({ id: null, name: 'Épic Games' })).toBe(true);
  });

  it('sperrt nichts, wenn nichts Passendes da ist, und nie Programme aus neverBlock', () => {
    expect(hit({ id: 'com.apple.Safari', name: 'Safari' })).toBe(false);
    expect(hit({})).toBe(false);
    expect(matchesBlocked({ id: 'com.apple.finder', name: 'Finder' }, [{ id: '', name: 'Finder' }], L.neverBlock)).toBe(false);
    expect(matchesBlocked({ id: 'COM.APPLE.FINDER', name: 'x' }, [{ id: 'com.apple.finder', name: 'Finder' }], L.neverBlock)).toBe(false);
    expect(matchesBlocked({ id: 'de.study.focus', name: 'Study Focus' }, [{ id: '', name: 'Study Focus' }], L.neverBlock)).toBe(false);
    expect(matchesBlocked({ id: 'a.b', name: 'x' }, [], L.neverBlock)).toBe(false);
  });
});

describe('Zähler und Verbindung', () => {
  it('liest die Tageszähler der Mac-App und begrenzt sie', () => {
    expect(readFocusBlockDay({ date: '2026-11-28', hides: 3.4, overrides: 1 })).toEqual({ date: '2026-11-28', hides: 3, overrides: 1 });
    expect(readFocusBlockDay({ date: '2026-11-28', hides: -4, overrides: 'x' })).toEqual({ date: '2026-11-28', hides: 0, overrides: 0 });
    expect(readFocusBlockDay({ date: '2026-11-28', hides: 1e9, overrides: 0 })?.hides).toBe(9999);
    for (const bad of [null, 'x', {}, { date: 'heute' }, { date: '2026-13-45' }, { date: 5 }]) expect(readFocusBlockDay(bad)).toBeNull();
  });

  it('baut den Verbindungstext und liest ihn wieder', () => {
    const url = 'https://abc.supabase.co/functions/v1/focus-state';
    const token = 'FOC-' + 'A2'.repeat(16);
    const text = connectionText(url + '/', token);
    expect(text).toBe(`${url}|${token}`);
    expect(parseConnectionText(`  ${text}\n`)).toEqual({ url, token });
  });

  it('lehnt falsche Verbindungstexte ab', () => {
    const token = 'FOC-' + 'A2'.repeat(16);
    for (const bad of ['', 'nur-text', `http://x.de/f|${token}`, `https://x.de|${token}`, `https://x.de/f|kurz`, `https://x.de/f|${token}|mehr`, `https://x.de/f|${token} x`, `|${token}`]) {
      expect(parseConnectionText(bad), bad).toBeNull();
    }
  });
});
