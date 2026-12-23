import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const UID = '11111111-2222-3333-4444-555555555555';
const TOKEN = 'FOC-ABCDEFGHJKLMNPQRSTUVWXYZ234567';
const HASH = createHash('sha256').update(TOKEN).digest('hex');
const MIN = 60_000;
const db = {
  settings: null, timer: null, days: [], upserts: [], deletes: [], touched: 0, lastUsed: null, hits: [], limited: false, failSave: false, queries: [], status: 'active',
};
globalThis.__cc = () => ({
  rpc: async (name, args) => { assert.equal(name, 'rate_hit'); db.hits.push(args); return { data: !db.limited }; },
  from: (table) => {
    const f = {};
    db.queries.push(table);
    const o = {
      select: () => o,
      eq: (c, v) => { f[c] = v; return o; },
      maybeSingle: async () => {
        if (table === 'focus_links') return f.token_hash === HASH ? { data: { id: 'l1', user_id: UID, last_used_at: db.lastUsed } } : { data: null };
        if (table === 'accounts') { assert.equal(f.user_id, UID); return { data: { status: db.status } }; }
        if (table === 'focus_block_settings') return { data: f.user_id === UID && db.settings !== null ? { data: db.settings } : null };
        if (table === 'timer_state') return { data: f.user_id === UID && db.timer !== null ? { state: db.timer } : null };
        if (table === 'focus_block_days') return { data: db.days.find((d) => d.user_id === f.user_id && d.date === f.date) ?? null };
        return { data: null };
      },
      upsert: async (row, opts) => { db.upserts.push({ table, row, opts }); return { error: db.failSave ? { message: 'x' } : null }; },
      update: () => ({ eq: async () => { db.touched++; return { error: null }; } }),
      delete: () => {
        const d = { eq: (c, v) => { f[c] = v; return d; }, lt: async (c, v) => { db.deletes.push({ table, user: f.user_id, [c]: v }); return { error: null }; } };
        return d;
      },
    };
    return o;
  },
});
const env = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service' };
let handler; globalThis.Deno = { env: { get: (k) => env[k] }, serve: (h) => { handler = h; } };
await import(process.env.FN_COPY);

const call = async (body = {}, token = TOKEN, method = 'POST', raw) => {
  const headers = token === null ? {} : { 'x-link-token': token };
  const r = await handler(new Request('http://x', { method, headers, body: method === 'POST' ? (raw ?? JSON.stringify(body)) : undefined }));
  return [r.status, await r.json().catch(() => null), r];
};
const reset = () => { db.settings = null; db.timer = null; db.days = []; db.upserts.length = 0; db.deletes.length = 0; db.touched = 0; db.lastUsed = null; db.hits.length = 0; db.limited = false; db.failSave = false; db.queries.length = 0; };
const on = (o = {}) => ({ enabled: true, level: 'soft', waitSeconds: 20, apps: [{ id: 'com.hnc.Discord', name: 'Discord' }], ...o });
const focus = (o = {}) => ({ status: 'running', phase: 'focus', durationMs: 25 * MIN, startedAt: Date.now() - 5 * MIN, elapsedMs: 0, ...o });
let n = 0; const ok = (name) => console.log(`✓ ${++n}. ${name}`);
let st, b;

// --- Zugang ---
reset(); [st] = await call({}, null); assert.equal(st, 401);
[st] = await call({}, 'zu-kurz'); assert.equal(st, 401);
[st] = await call({}, 'FOC-' + 'X'.repeat(40)); assert.equal(st, 401);
[st] = await call({}, TOKEN, 'GET'); assert.equal(st, 405);
[st] = await call({}, 'x'.repeat(201)); assert.equal(st, 401);
assert.equal(db.hits.length, 0); assert.equal(db.queries.filter((t) => t !== 'focus_links').length, 0); ok('ohne oder mit falschem Code abgewiesen, nur POST, nichts angefasst');

reset(); db.settings = on(); db.timer = focus(); db.status = 'blocked'; [st, b] = await call({ report: { date: '2026-11-28', hides: 3, overrides: 1 } }); assert.equal(st, 401); assert.equal(b.apps, undefined); assert.equal(db.upserts.length, 0); db.status = 'active';
ok('gesperrtes Konto: der Code gilt nicht mehr, nichts wird gespeichert');

// --- laufender Fokus sperrt ---
reset(); db.settings = on({ level: 'strict', waitSeconds: 30 }); db.timer = focus();
const before = Date.now();
[st, b] = await call();
assert.equal(st, 200); assert.equal(b.ok, true); assert.equal(b.active, true);
assert.ok(b.now >= before && b.now <= Date.now()); assert.ok(Math.abs(b.until - (b.now + 20 * MIN)) < 5, 'until = jetzt + Rest');
assert.deepEqual([b.level, b.waitSeconds, b.overrideMinutes, b.offlineMaxMinutes], ['strict', 30, 5, 5]);
assert.deepEqual(b.pollSeconds, { idle: 30, active: 10 }); assert.deepEqual(b.apps, [{ id: 'com.hnc.Discord', name: 'Discord' }]);
assert.ok(b.neverBlock.includes('com.apple.finder') && b.neverBlock.includes('de.study.focus'));
ok('laufender Fokus-Timer: aktiv, Ende, Stufe, Wartezeit, Liste, Abfrageabstände und Schutzliste');

// --- nicht gesperrt ---
for (const [name, timer] of [['pausiert', focus({ status: 'paused' })], ['Leerlauf', focus({ status: 'idle' })], ['kurze Pause', focus({ phase: 'shortBreak' })], ['lange Pause', focus({ phase: 'longBreak' })], ['abgelaufen', focus({ startedAt: Date.now() - 30 * MIN })], ['kaputt', { status: 'running' }], ['kein Zustand', null]]) {
  reset(); db.settings = on(); db.timer = timer; [st, b] = await call();
  assert.equal(st, 200, name); assert.equal(b.active, false, name); assert.equal(b.until, null, name);
}
ok('pausiert, Leerlauf, Pausen, abgelaufen, kaputt und ohne Timer: nicht aktiv');
reset(); db.settings = on({ enabled: false }); db.timer = focus(); [st, b] = await call();
assert.equal(b.active, false); assert.deepEqual(b.apps, []); ok('ausgeschaltet: nie aktiv und keine Liste, auch bei laufendem Fokus');
reset(); db.timer = focus(); [st, b] = await call(); assert.equal(b.active, false); assert.equal(b.level, 'soft'); ok('ohne gespeicherte Einstellungen: aus');

// --- gespeicherte Einstellungen werden geprüft ---
reset(); db.timer = focus();
db.settings = { enabled: true, level: 'hart', waitSeconds: 99999, apps: [{ id: 'com.apple.finder', name: 'Finder' }, { id: 'de.study.focus', name: 'Study Focus' }, { id: '', name: 'Steam' }, { id: '', name: 'steam' }, null, 7, { id: 'com.apple.Terminal', name: 'Terminal' }] };
[st, b] = await call(); assert.equal(st, 200); assert.equal(b.level, 'soft'); assert.equal(b.waitSeconds, 120); assert.deepEqual(b.apps, [{ id: '', name: 'Steam' }]);
for (const junk of ['x', 5, [], { apps: 'x' }, { enabled: true, apps: { a: 1 } }]) { reset(); db.settings = junk; db.timer = focus(); [st, b] = await call(); assert.equal(st, 200); assert.deepEqual(b.apps, []); }
ok('Sperrliste aus der Datenbank wird geprüft: Finder, Study Focus, Terminal, Doppelte und Müll fallen weg, Wartezeit begrenzt');

// --- Zähler ---
reset(); db.settings = on(); [st, b] = await call({ report: { date: '2026-11-28', hides: 3, overrides: 1 } });
assert.equal(st, 200); assert.deepEqual(db.upserts[0].row, { user_id: UID, date: '2026-11-28', hides: 3, overrides: 1 }); assert.deepEqual(db.upserts[0].opts, { onConflict: 'user_id,date' });
assert.equal(db.deletes.length, 1); assert.equal(db.deletes[0].user, UID); assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(db.deletes[0].date)); ok('Zähler des Tages werden gespeichert, alte Tage aufgeräumt');
reset(); db.days = [{ user_id: UID, date: '2026-11-28', hides: 9, overrides: 4 }]; await call({ report: { date: '2026-11-28', hides: 3, overrides: 6 } });
assert.deepEqual(db.upserts[0].row, { user_id: UID, date: '2026-11-28', hides: 9, overrides: 6 }); ok('es gilt je Zähler der höhere Wert, erneutes Senden verkleinert nichts');
reset(); [st, b] = await call({ report: { date: '2026-11-28', hides: -4, overrides: 1e9 } }); assert.deepEqual(db.upserts[0].row, { user_id: UID, date: '2026-11-28', hides: 0, overrides: 9999 }); ok('Zähler werden begrenzt (0 bis 9999)');
for (const bad of [{ report: 'x' }, { report: { date: 'heute' } }, { report: null }, { report: {} }]) { reset(); [st] = await call(bad); assert.equal(st, 400, JSON.stringify(bad)); assert.equal(db.upserts.length, 0); }
reset(); [st] = await call({ report: { date: '2099-01-01', hides: 1, overrides: 0 } }); assert.equal(st, 200); assert.equal(db.upserts.length, 0);
ok('ungültiger Bericht: 400, Datum weit in der Zukunft: ignoriert');
reset(); db.failSave = true; [st, b] = await call({ report: { date: '2026-11-28', hides: 1, overrides: 0 } }); assert.equal(st, 500); assert.equal(b.error, 'save_failed'); ok('Speicherfehler beim Zähler: 500');
reset(); const r = await handler(new Request('http://x', { method: 'POST', headers: { 'x-link-token': TOKEN }, body: '{kaputt' })); assert.equal(r.status, 400);
[st] = await call([], TOKEN); assert.equal(st, 400); [st] = await call({}, TOKEN, 'POST', ''); assert.equal(st, 200); ok('kaputtes JSON: 400, leerer Rumpf ist erlaubt');

// --- last_used_at ---
reset(); db.settings = on(); db.lastUsed = new Date(Date.now() - 60_000).toISOString(); await call(); assert.equal(db.touched, 0);
reset(); db.lastUsed = new Date(Date.now() - 20 * MIN).toISOString(); await call(); assert.equal(db.touched, 1);
reset(); db.lastUsed = null; await call(); assert.equal(db.touched, 1); ok('zuletzt benutzt wird höchstens alle 10 Minuten geschrieben');

// --- Anfragegrenze ---
reset(); await call(); assert.deepEqual(db.hits[0], { p_key: 'focus:l1', p_max: 900, p_window_seconds: 3600 });
db.limited = true; db.queries.length = 0; [st, b] = await call(); assert.equal(st, 429); assert.equal(b.error, 'rate_limited'); assert.equal(db.queries.filter((t) => t !== 'focus_links').length, 0);
reset(); [st] = await call({}, 'FOC-FALSCHFALSCHFALSCHFALSCH'); assert.equal(st, 401); assert.equal(db.hits.length, 0);
ok('Anfragegrenze je Verbindung (900 pro Stunde), erst nach gültigem Code gezählt, bei Überschreitung keine Abfrage');

// --- Antwort ohne Inhalte ---
reset(); db.settings = on(); db.timer = focus({ subjectId: 'geheim', runId: 'x', deviceId: 'd' }); [st, b] = await call();
assert.deepEqual(Object.keys(b).sort(), ['active', 'apps', 'level', 'neverBlock', 'now', 'offlineMaxMinutes', 'ok', 'overrideMinutes', 'pollSeconds', 'until', 'waitSeconds'].sort());
assert.ok(!JSON.stringify(b).includes('geheim')); ok('die Antwort enthält nur das Nötige (kein Fach, keine Geräte-ID)');
const [, , resp] = await call(); assert.equal(resp.headers.get('Cache-Control'), 'no-store'); ok('Antwort wird nicht zwischengespeichert');
