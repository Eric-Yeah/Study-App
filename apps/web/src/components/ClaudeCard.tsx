import { useCallback, useEffect, useState } from 'react';
import { CONFIG, canUndo, readUndo, type UndoOp } from '@study/core';
import { useUserId } from '../lib/auth';
import { supabase } from '../lib/supabase';
import { useStore } from '../state/store';
import { CLAUDE_LINKS_CHANGED } from './ClaudeSync';

interface Link {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}

interface Change {
  id: string;
  created_at: string;
  tool: string;
  summary: string;
  undo: unknown;
  undone_at: string | null;
}

const C = CONFIG.claude;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ohne 0/O, 1/I

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return 'CLD-' + [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const fmt = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : 'noch nie';

/** Spalten, die eine Zeile beim Wiederherstellen eindeutig machen (für upsert). */
const CONFLICT: Record<UndoOp['table'], string> = {
  claude_plan_blocks: 'id',
  tasks: 'id',
  exams: 'id',
  exam_topics: 'id',
  subjects: 'id',
  plan_settings: 'user_id',
  day_overrides: 'user_id,date',
  focus_sessions: 'id',
};

/** Einstellungen → Claude: Verbindung für den Connector in Claude, Protokoll der Änderungen mit „Rückgängig“. */
export function ClaudeCard() {
  const userId = useUserId();
  const { state, dispatch } = useStore();
  const [links, setLinks] = useState<Link[]>([]);
  const [changes, setChanges] = useState<Change[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [l, c] = await Promise.all([
      supabase.from('claude_links').select('id, label, created_at, last_used_at').order('created_at'),
      supabase.from('claude_changes').select('id, created_at, tool, summary, undo, undone_at').order('created_at', { ascending: false }).limit(20),
    ]);
    if (l.error || c.error) {
      setError('Die Verbindung konnte nicht geladen werden. Wurde die Migration für Claude in Supabase ausgeführt?');
    } else {
      setLinks(l.data ?? []);
      setChanges(c.data ?? []);
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(id);
  }, [load]);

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
    const { error: err } = await supabase.from('claude_links').insert({ user_id: userId, token_hash: hash, label: 'Claude' });
    if (err) {
      setError(links.length >= C.maxLinks ? `Es sind höchstens ${C.maxLinks} Verbindungen möglich. Trenne zuerst eine alte.` : 'Code konnte nicht erzeugt werden.');
      return;
    }
    const base = (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? '';
    setUrl(`${base}/functions/v1/claude-mcp/${t}`);
    window.dispatchEvent(new Event(CLAUDE_LINKS_CHANGED));
    await load();
  };

  const removeLink = async (id: string) => {
    if (!confirm('Verbindung trennen? Claude kann dann nichts mehr lesen oder ändern.')) return;
    const { error: err } = await supabase.from('claude_links').delete().eq('id', id);
    if (err) setError('Verbindung konnte nicht getrennt werden.');
    setUrl(null);
    window.dispatchEvent(new Event(CLAUDE_LINKS_CHANGED));
    await load();
  };

  const undo = async (c: Change) => {
    const ops = readUndo(c.undo);
    if (!ops || !canUndo({ createdAt: c.created_at, undoneAt: c.undone_at, undo: c.undo })) return;
    if (!confirm(`„${c.summary}“ zurücknehmen? Die betroffenen Einträge werden auf den Stand davor gesetzt, spätere eigene Änderungen daran gehen verloren.`)) return;
    setBusyId(c.id);
    setError(null);
    try {
      // Erst löschen, dann wiederherstellen (Reihenfolge wie beim Anlegen rückwärts)
      for (const op of ops) {
        for (const match of op.delete ?? []) {
          const { error: err } = await supabase.from(op.table).delete().match(match);
          if (err) throw new Error(err.message);
        }
      }
      for (const op of ops) {
        if (!op.upsert) continue;
        const rows = op.upsert.map((r) => ({ ...r, user_id: userId }));
        const { error: err } = await supabase.from(op.table).upsert(rows, { onConflict: CONFLICT[op.table] });
        if (err) throw new Error(err.message);
      }
      const { error: err } = await supabase.from('claude_changes').update({ undone_at: new Date().toISOString() }).eq('id', c.id);
      if (err) throw new Error(err.message);
    } catch (e) {
      setError(`Zurücknehmen hat nicht ganz geklappt: ${e instanceof Error ? e.message : 'Fehler'}. Es kann halb zurückgesetzt sein, sieh im Plan nach.`);
    } finally {
      setBusyId(null);
      await load();
    }
  };

  return (
    <div className="card stack">
      <div className="between">
        <h2>Claude</h2>
        <span className={`tag${links.length ? '' : ' warn'}`}>{links.length ? 'verbunden' : 'nicht verbunden'}</span>
      </div>
      <p className="muted">
        Verbinde Claude (claude.ai oder die Claude-App) mit der Study App. Dann bespricht Claude mit dir Lernzeit und Lerntage, liest deine Fächer,
        Klausuren, Noten und den bisherigen Lernstand und schreibt den Plan selbst in die App. Der automatische Vorschlag der App (Priorität,
        Gesamtzeit, Vorlauf) liegt daneben und ist nachrangig: Claude macht erst seinen eigenen Plan, nennt dir dann den Vorschlag der App und
        ändert erst nach deinem Ja etwas. Alles, was Claude ändert, steht unten und lässt sich zurücknehmen.
      </p>

      {!loaded ? (
        <p className="hint">Lädt …</p>
      ) : (
        <>
          {links.map((l) => (
            <div key={l.id} className="between">
              <div>
                <strong>{l.label}</strong>
                <p className="hint">
                  Verbunden seit {fmt(l.created_at)}, zuletzt benutzt: {fmt(l.last_used_at)}
                </p>
              </div>
              <button type="button" className="btn btn-ghost btn-danger" onClick={() => void removeLink(l.id)}>
                Trennen
              </button>
            </div>
          ))}

          {url && (
            <div className="tile stack">
              <p className="muted">
                Deine Connector-Adresse. Sie wird nur jetzt angezeigt und gibt Zugriff auf deine Daten, behandle sie wie ein Passwort. In Claude:
                Einstellungen → Connectors → Benutzerdefinierten Connector hinzufügen, Name „Study App“, diese Adresse einfügen, die OAuth-Felder
                leer lassen.
              </p>
              <code style={{ wordBreak: 'break-all', fontSize: 13 }}>{url}</code>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void navigator.clipboard?.writeText(url).then(() => setCopied(true));
                }}
              >
                {copied ? 'Kopiert' : 'Adresse kopieren'}
              </button>
            </div>
          )}

          {error && (
            <p className="notice" role="alert">
              {error}
            </p>
          )}
          <button type="button" className="btn" onClick={() => void createLink()}>
            {links.length ? 'Neue Adresse erzeugen' : 'Verbindung erzeugen'}
          </button>
          <p className="hint">
            Claude darf lesen: Fächer, Klausuren, Themen, Aufgaben, Lernzeit, Noten, Stundenplan, Zusammenfassungen deiner Notizen. Claude darf ändern:
            seinen Plan, Tageslimit und lernfreie Tage, Aufgaben, Klausurtermine und Themenlisten, Fach-Einstellungen. Nie: Konto, Passwort,
            Lanis-Zugang, Dateien, andere Einstellungen. Lösche eine Verbindung, wenn du die Adresse verloren oder weitergegeben hast.
          </p>

          <hr />
          <label className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
            <input
              type="checkbox"
              style={{ marginTop: 4 }}
              checked={state.betaBlockTimes}
              onChange={(e) => dispatch({ type: 'setBetaBlockTimes', on: e.target.checked })}
            />
            <span>
              <strong>Block-Zeiten und Tagesbilanz</strong> <span className="tag">Beta</span>
              <span className="hint" style={{ display: 'block' }}>
                Claude kann Blöcken eine Uhrzeit geben. Wenn du mit Claude einen Block durcharbeitest, startet und beendet er ihn selbstständig, ohne
                jedes Mal zu fragen, und die Zeit wird vom Server gemessen. Plan minus gebrauchte Zeit ergibt die Tagesbilanz: 60 min geplant und 70
                gebraucht sind 10 min im Minus, 50 gebraucht sind 10 min im Plus. Nur fertige Blöcke zählen, nichts wird auf den nächsten Tag übertragen.
                Die Zeit zählt auch als Lernzeit. Alles steht unten im Protokoll und lässt sich zurücknehmen.
              </span>
            </span>
          </label>

          {changes.length > 0 && (
            <>
              <hr />
              <strong>Änderungen von Claude</strong>
              {changes.map((c) => {
                const can = canUndo({ createdAt: c.created_at, undoneAt: c.undone_at, undo: c.undo });
                return (
                  <div key={c.id} className="between" style={{ gap: 10, alignItems: 'flex-start' }}>
                    <div style={{ minWidth: 0 }}>
                      <span className={c.undone_at ? 'done-text' : ''}>{c.summary}</span>
                      <p className="hint">
                        {fmt(c.created_at)}
                        {c.undone_at ? ' · zurückgenommen' : ''}
                      </p>
                    </div>
                    {can && (
                      <button type="button" className="btn btn-ghost" disabled={busyId === c.id} onClick={() => void undo(c)}>
                        Rückgängig
                      </button>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </>
      )}
    </div>
  );
}
