import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { CONFIG, connectionText, defaultFocusBlock, readFocusBlock, readFocusBlockDay, type FocusBlockSettings } from '@study/core';
import { useUserId } from '../lib/auth';
import { supabase } from '../lib/supabase';
import { Segmented } from './Segmented';

interface Link {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}

const F = CONFIG.focusBlock;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ohne 0/O, 1/I

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return 'FOC-' + [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const fmt = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : 'noch nie';

const todayKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Einstellungen → Apps am Mac sperren: Sperrliste, Stufe und die Verbindung zur Mac-App (apps/mac-focus). */
export function FocusBlockCard() {
  const userId = useUserId();
  const [settings, setSettings] = useState<FocusBlockSettings>(() => defaultFocusBlock(F));
  const [loaded, setLoaded] = useState(false);
  const [links, setLinks] = useState<Link[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [today, setToday] = useState<{ hides: number; overrides: number } | null>(null);
  const [name, setName] = useState('');
  const dirty = useRef(false);
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    const [s, l, d] = await Promise.all([
      supabase.from('focus_block_settings').select('data').eq('user_id', userId).maybeSingle(),
      supabase.from('focus_links').select('id, label, created_at, last_used_at').order('created_at'),
      supabase.from('focus_block_days').select('date, hides, overrides').eq('date', todayKey()).maybeSingle(),
    ]);
    if (s.error || l.error) {
      setError('Die Einstellungen konnten nicht geladen werden. Wurde die Migration für die Sperre in Supabase ausgeführt?');
    } else {
      if (!dirty.current) setSettings(readFocusBlock(s.data?.data, F));
      setLinks(l.data ?? []);
    }
    const day = readFocusBlockDay(d.data);
    setToday(day ? { hides: day.hides, overrides: day.overrides } : null);
    setLoaded(true);
  }, [userId]);

  useEffect(() => {
    void load();
    // Zähler und Verbindungen alle halbe Minute auffrischen, solange die Seite offen ist
    const id = window.setInterval(() => {
      if (!dirty.current) void load();
    }, 30_000);
    return () => window.clearInterval(id);
  }, [load]);

  const save = useCallback(
    (next: FocusBlockSettings) => {
      dirty.current = true;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(async () => {
        const { error: err } = await supabase
          .from('focus_block_settings')
          .upsert({ user_id: userId, data: next, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
        setSaveError(Boolean(err));
        if (!err) dirty.current = false;
      }, 500);
    },
    [userId],
  );

  const change = (patch: Partial<FocusBlockSettings>) => {
    const next = readFocusBlock({ ...settings, ...patch }, F);
    setSettings(next);
    save(next);
  };

  const addApp = (id: string, appName: string) => {
    if (settings.apps.length >= F.maxApps) return;
    change({ apps: [...settings.apps, { id, name: appName }] });
  };
  const removeApp = (index: number) => change({ apps: settings.apps.filter((_, i) => i !== index) });

  const addByName = (e: FormEvent) => {
    e.preventDefault();
    const t = name.trim();
    if (!t) return;
    const isId = /^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(t) && t.includes('.');
    addApp(isId ? t : '', isId ? t.split('.').pop() ?? t : t);
    setName('');
  };

  const createLink = async () => {
    setError(null);
    setCopied(false);
    const t = newToken();
    let hash: string;
    try {
      hash = await sha256Hex(t);
    } catch {
      setError('Dieser Browser kann den Code nicht sicher erzeugen. Öffne die App über https.');
      return;
    }
    const { error: err } = await supabase.from('focus_links').insert({ user_id: userId, token_hash: hash, label: 'Mac' });
    if (err) {
      setError(links.length >= F.maxLinks ? `Es sind höchstens ${F.maxLinks} Verbindungen möglich. Trenne zuerst eine alte.` : 'Code konnte nicht erzeugt werden.');
      return;
    }
    const base = (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? '';
    setToken(connectionText(`${base}/functions/v1/focus-state`, t));
    await load();
  };

  const removeLink = async (id: string) => {
    if (!confirm('Verbindung trennen? Die Mac-App sperrt dann nichts mehr.')) return;
    const { error: err } = await supabase.from('focus_links').delete().eq('id', id);
    if (err) setError('Verbindung konnte nicht getrennt werden.');
    setToken(null);
    await load();
  };

  const taken = (id: string, n: string) => settings.apps.some((a) => (id && a.id.toLowerCase() === id.toLowerCase()) || (!a.id && a.name.toLowerCase() === n.toLowerCase()));

  return (
    <div className="card stack">
      <div className="between">
        <h2>Apps am Mac sperren</h2>
        <span className={`tag${settings.enabled ? '' : ' warn'}`}>{settings.enabled ? 'an' : 'aus'}</span>
      </div>
      <p className="muted">
        Während einer Fokusphase hält die kleine Mac-App ausgewählte Programme (zum Beispiel Discord oder Steam) zurück. In den Pausen und danach
        sind sie wieder frei. Das ist eine zweite Hürde, kein Schloss: Wer die Mac-App beendet, hebt sie auf. Der Browser mit der Study App sollte
        nicht auf der Liste stehen.
      </p>

      {!loaded ? (
        <p className="hint">Lädt …</p>
      ) : (
        <>
          <label className="row" style={{ gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={settings.enabled} onChange={(e) => change({ enabled: e.target.checked })} /> Sperre in der Fokusphase
          </label>

          <div className="stack" style={{ gap: 8 }}>
            <Segmented
              label="Stufe"
              value={settings.level}
              onChange={(level) => change({ level })}
              options={[
                { value: 'soft', label: 'Sanft' },
                { value: 'strict', label: 'Streng' },
              ]}
            />
            <p className="hint">
              {settings.level === 'soft'
                ? 'Sanft: Die App wird sofort wieder verborgen, ein kurzer Hinweis zeigt die Restzeit.'
                : `Streng: Ein Bildschirm zeigt die Restzeit. Erst nach ${settings.waitSeconds} Sekunden Wartezeit kannst du die App für ${F.overrideMinutes} Minuten trotzdem öffnen. Jede Umgehung wird mitgezählt.`}
            </p>
            {settings.level === 'strict' && (
              <label className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                Wartezeit
                <input
                  type="number"
                  min={F.waitSeconds.min}
                  max={F.waitSeconds.max}
                  value={settings.waitSeconds}
                  onChange={(e) => change({ waitSeconds: Number(e.target.value) })}
                  style={{ width: 80 }}
                  aria-label="Wartezeit in Sekunden"
                />
                Sekunden
              </label>
            )}
          </div>

          <div className="stack" style={{ gap: 8 }}>
            <strong>Gesperrte Programme</strong>
            {settings.apps.length === 0 && <p className="hint">Noch keine. Tippe einen Vorschlag an oder gib einen Namen ein.</p>}
            {settings.apps.map((a, i) => (
              <div key={`${a.id}|${a.name}`} className="between">
                <span>
                  {a.name}
                  {a.id && <span className="hint"> · {a.id}</span>}
                </span>
                <button type="button" className="btn btn-ghost" onClick={() => removeApp(i)} aria-label={`${a.name} entfernen`}>
                  Entfernen
                </button>
              </div>
            ))}
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {F.presets
                .filter((p) => !taken(p.id, p.name))
                .map((p) => (
                  <button key={p.id} type="button" className="btn btn-ghost" onClick={() => addApp(p.id, p.name)} disabled={settings.apps.length >= F.maxApps}>
                    + {p.name}
                  </button>
                ))}
            </div>
            <form className="row" style={{ gap: 8 }} onSubmit={addByName}>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Programmname oder Bundle-ID"
                maxLength={F.maxNameLength}
                aria-label="Programm hinzufügen"
                style={{ flex: 1 }}
              />
              <button type="submit" className="btn" disabled={!name.trim() || settings.apps.length >= F.maxApps}>
                Hinzufügen
              </button>
            </form>
            <p className="hint">
              Der Name muss genau so heißen wie im Programme-Ordner (ohne „.app“). Genauer ist die Bundle-ID, die die Mac-App im Menü unter „Laufende
              Programme“ zeigt. Finder, Systemeinstellungen, Aktivitätsanzeige und Terminal lassen sich nie sperren.
            </p>
          </div>

          {today && (
            <p className="muted">
              Heute: {today.hides}× verborgen, {today.overrides}× umgangen.
            </p>
          )}
          {saveError && (
            <p className="notice" role="alert">
              Die Einstellungen konnten nicht gespeichert werden.
            </p>
          )}

          <hr />
          <strong>Mac-App verbinden</strong>
          <p className="hint">
            Die Mac-App holt sich vom Server nur, ob gerade gesperrt wird und die Liste oben. Sie meldet nur Zähler zurück, nie, welche Programme du
            benutzt. Den Aufbau der App erklärt <code>apps/mac-focus/README.md</code>.
          </p>
          {links.map((l) => (
            <div key={l.id} className="between">
              <div>
                <strong>{l.label}</strong>
                <p className="hint">
                  Verbunden seit {fmt(l.created_at)}, zuletzt gefragt: {fmt(l.last_used_at)}
                </p>
              </div>
              <button type="button" className="btn btn-ghost btn-danger" onClick={() => void removeLink(l.id)}>
                Trennen
              </button>
            </div>
          ))}
          {token && (
            <div className="tile stack">
              <p className="muted">Dein Verbindungstext. Er wird nur jetzt angezeigt. Füge ihn in der Mac-App unter „Verbinden …“ ein.</p>
              <code style={{ wordBreak: 'break-all', fontSize: 14 }}>{token}</code>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void navigator.clipboard?.writeText(token).then(() => setCopied(true));
                }}
              >
                {copied ? 'Kopiert' : 'Text kopieren'}
              </button>
            </div>
          )}
          {error && (
            <p className="notice" role="alert">
              {error}
            </p>
          )}
          <button type="button" className="btn" onClick={() => void createLink()}>
            {links.length ? 'Neuen Code erzeugen' : 'Code erzeugen'}
          </button>
        </>
      )}
    </div>
  );
}
