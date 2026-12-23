// Supabase Edge Function (Deno): sagt der Mac-App (apps/mac-focus), ob gerade gesperrt werden soll und was.
//
// WICHTIG: Beim Deployen "Verify JWT" AUSSCHALTEN (npx supabase functions deploy focus-state --no-verify-jwt).
// Die Mac-App hat kein Konto in der Study App, die Anfrage wird über den Verbindungscode im Header x-link-token geprüft.
//
// Anfrage (POST, JSON):  {}  oder  { "report": { "date": "2026-11-28", "hides": 3, "overrides": 1 } }
// Antwort: { ok, now, active, until, level, waitSeconds, overrideMinutes, apps: [{ id, name }], pollSeconds: { idle, active }, offlineMaxMinutes }
// - Ob gesperrt wird, rechnet diese Function aus timer_state (readFocusBlock, focusBlockStatus aus _shared/focusBlock.ts).
//   `now` und `until` kommen von der Serveruhr, die Mac-App rechnet den Unterschied zu ihrer Uhr selbst aus.
// - Ohne Einschaltung oder ohne laufenden Fokus: active false, apps leer. Nichts aus der Datenbank geht ungeprüft hinaus.
// - Der Code wird nur als SHA-256-Hash mit focus_links.token_hash verglichen. Höchstens CONFIG.focusBlock.maxRequestsPerHour je Verbindung.
// - report: Zähler (verborgen, umgangen) des Tages. Gespeichert wird nur der höhere Wert, damit ein erneutes Senden nie etwas verkleinert.
//   Nur Zahlen, nie ein Programmname.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { isActiveAccount } from '../_shared/activeAccount.ts';
import { CONFIG } from '../_shared/config.ts';
import { focusBlockStatus, readFocusBlock, readFocusBlockDay } from '../_shared/focusBlock.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-link-token, authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const F = CONFIG.focusBlock;
const TOUCH_EVERY_MS = 10 * 60_000; // last_used_at höchstens alle 10 Minuten schreiben

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const token = (req.headers.get('x-link-token') ?? '').trim();
  if (token.length < 20 || token.length > 200) return json({ error: 'unauthorized' }, 401);

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });

  const { data: link } = await db
    .from('focus_links')
    .select('id, user_id, last_used_at')
    .eq('token_hash', await sha256Hex(token))
    .maybeSingle();
  if (!link) return json({ error: 'unauthorized' }, 401);
  const { data: allowed } = await db.rpc('rate_hit', { p_key: `focus:${link.id}`, p_max: F.maxRequestsPerHour, p_window_seconds: 3600 });
  if (allowed !== true) return json({ error: 'rate_limited' }, 429);
  if (!(await isActiveAccount(db, link.user_id))) return json({ error: 'unauthorized' }, 401); // gesperrtes Konto

  let body: { report?: unknown } = {};
  try {
    const text = await req.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return json({ error: 'bad_request' }, 400);

  const now = Date.now();

  // Zähler des Tages: nur der höhere Wert gilt
  const day = body.report === undefined ? null : readFocusBlockDay(body.report);
  if (body.report !== undefined && !day) return json({ error: 'bad_request' }, 400);
  if (day && Date.parse(day.date) <= now + 2 * 86_400_000) {
    const { data: old } = await db.from('focus_block_days').select('hides, overrides').eq('user_id', link.user_id).eq('date', day.date).maybeSingle();
    const row = {
      user_id: link.user_id,
      date: day.date,
      hides: Math.max(day.hides, Number(old?.hides) || 0),
      overrides: Math.max(day.overrides, Number(old?.overrides) || 0),
    };
    const { error } = await db.from('focus_block_days').upsert(row, { onConflict: 'user_id,date' });
    if (error) return json({ error: 'save_failed' }, 500);
    const cutoff = new Date(now - F.keepDays * 86_400_000).toISOString().slice(0, 10);
    await db.from('focus_block_days').delete().eq('user_id', link.user_id).lt('date', cutoff);
  }

  const [{ data: settingsRow }, { data: timerRow }] = await Promise.all([
    db.from('focus_block_settings').select('data').eq('user_id', link.user_id).maybeSingle(),
    db.from('timer_state').select('state').eq('user_id', link.user_id).maybeSingle(),
  ]);
  const settings = readFocusBlock(settingsRow?.data, F);
  const status = settings.enabled ? focusBlockStatus(timerRow?.state, now, F) : { active: false, until: null };

  if (!link.last_used_at || now - Date.parse(link.last_used_at) > TOUCH_EVERY_MS) {
    await db.from('focus_links').update({ last_used_at: new Date(now).toISOString() }).eq('id', link.id);
  }

  return json({
    ok: true,
    now,
    active: status.active,
    until: status.until,
    level: settings.level,
    waitSeconds: settings.waitSeconds,
    overrideMinutes: F.overrideMinutes,
    apps: settings.enabled ? settings.apps : [],
    neverBlock: F.neverBlock,
    pollSeconds: F.pollSeconds,
    offlineMaxMinutes: F.offlineMaxMinutes,
  });
});
