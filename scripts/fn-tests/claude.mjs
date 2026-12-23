import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const UID = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
const TOKEN = 'CLD-ABCDEFGHJKLMNPQRSTUVWXYZ234567';
const HASH = createHash('sha256').update(TOKEN).digest('hex');
globalThis.__fnNow = () => Date.parse('2026-12-08T10:00:00Z'); // Dienstag 8.12.2026, Berliner Datum 2026-12-08
const TODAY = '2026-12-08';

// --- kleine Datenbank im Speicher mit dem Teil der Supabase-API, den die Function braucht ---
let tables = {};
const state = { limited: false, hits: [], fail: null, queried: [] };
const matchRow = (r, filters) => filters.every((f) => f(r));
function builder(table) {
  state.queried.push(table);
  const st = { op: 'select', filters: [], order: null, limit: null, single: false, payload: null, opts: null };
  const exec = () => {
    const rows = (tables[table] ??= []);
    if (state.fail && state.fail.table === table && state.fail.op === st.op) {
      const f = state.fail;
      if (!f.times || --f.times <= 0) state.fail = null;
      return { data: null, error: { message: 'kaputt' } };
    }
    if (st.op === 'select') {
      let out = rows.filter((r) => matchRow(r, st.filters)).map((r) => ({ ...r }));
      if (st.order) out.sort((a, b) => (a[st.order.col] < b[st.order.col] ? -1 : a[st.order.col] > b[st.order.col] ? 1 : 0) * (st.order.asc ? 1 : -1));
      if (st.limit !== null) out = out.slice(0, st.limit);
      return { data: st.single ? out[0] ?? null : out, error: null };
    }
    if (st.op === 'insert') {
      const list = Array.isArray(st.payload) ? st.payload : [st.payload];
      for (const r of list) if (r.id !== undefined && rows.some((x) => x.id === r.id)) return { data: null, error: { message: 'duplicate key' } };
      rows.push(...list.map((r) => ({ ...r })));
      return { data: null, error: null };
    }
    if (st.op === 'upsert') {
      const keys = (st.opts?.onConflict ?? 'id').split(',');
      const list = Array.isArray(st.payload) ? st.payload : [st.payload];
      for (const r of list) {
        const at = rows.findIndex((x) => keys.every((k) => x[k] === r[k]));
        if (at >= 0) rows[at] = { ...rows[at], ...r };
        else rows.push({ ...r });
      }
      return { data: null, error: null };
    }
    if (st.op === 'update') {
      for (const r of rows) if (matchRow(r, st.filters)) Object.assign(r, st.payload);
      return { data: null, error: null };
    }
    if (st.op === 'delete') {
      tables[table] = rows.filter((r) => !matchRow(r, st.filters));
      return { data: null, error: null };
    }
    throw new Error('op?');
  };
  const b = {
    select: () => b,
    insert: (p) => ((st.op = 'insert'), (st.payload = p), b),
    upsert: (p, o) => ((st.op = 'upsert'), (st.payload = p), (st.opts = o), b),
    update: (p) => ((st.op = 'update'), (st.payload = p), b),
    delete: () => ((st.op = 'delete'), b),
    eq: (c, v) => (st.filters.push((r) => r[c] === v), b),
    gte: (c, v) => (st.filters.push((r) => r[c] >= v), b),
    lte: (c, v) => (st.filters.push((r) => r[c] <= v), b),
    lt: (c, v) => (st.filters.push((r) => r[c] < v), b),
    neq: (c, v) => (st.filters.push((r) => r[c] !== v), b),
    not: (c, op, v) => (st.filters.push((r) => (op === 'is' ? r[c] !== v : r[c] !== v)), b),
    is: (c, v) => (st.filters.push((r) => (r[c] ?? null) === v), b),
    in: (c, vs) => (st.filters.push((r) => vs.includes(r[c])), b),
    order: (col, o) => ((st.order = { col, asc: o?.ascending !== false }), b),
    limit: (n) => ((st.limit = n), b),
    maybeSingle: () => ((st.single = true), b),
    then: (res, rej) => Promise.resolve(exec()).then(res, rej),
  };
  return b;
}
globalThis.__cc = () => ({
  from: builder,
  schema: (name) => ({ from: (table) => builder(`${name}.${table}`) }),
  rpc: async (name, args) => {
    assert.equal(name, 'rate_hit');
    state.hits.push(args);
    return { data: !state.limited };
  },
});
const env = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service' };
let handler;
globalThis.Deno = { env: { get: (k) => env[k] }, serve: (h) => { handler = h; } };
await import(process.env.FN_COPY);

const dumped = [];
const seed = () => {
  if (tables.claude_changes) dumped.push(...tables.claude_changes);
  state.limited = false; state.hits.length = 0; state.fail = null; state.queried.length = 0;
  tables = {
    claude_links: [{ id: 'l1', user_id: UID, token_hash: HASH, last_used_at: null }],
    accounts: [{ user_id: UID, status: 'active' }],
    profiles: [{ user_id: UID, name: 'Eric', role: 'student_school', stage: 'Q1', federal_state: 'HE' }],
    subjects: [
      { id: 's-math', user_id: UID, name: 'Mathe', type: 'problems', status: 'active', is_advanced: true, is_exam_subject: false, points: 9, difficulty: 3, scope: 'school' },
      { id: 's-art', user_id: UID, name: 'Kunst', type: 'knowledge', status: 'active', is_advanced: false, is_exam_subject: false, points: 14, difficulty: 1, scope: 'school' },
      { id: 's-uni', user_id: UID, name: 'Analysis', type: 'problems', status: 'active', is_advanced: false, is_exam_subject: false, points: null, difficulty: 4, scope: 'uni', ects: 6 },
      { id: 's-fremd', user_id: OTHER, name: 'Fremd', type: 'problems', status: 'active', is_advanced: false, is_exam_subject: false, points: 5, difficulty: 2, scope: 'school' },
    ],
    exams: [
      { id: 'e-math', user_id: UID, subject_id: 's-math', title: 'Klausur 2', date: '2026-12-20', priority_manual: null, total_hours_manual: null, start_days_manual: null, external_id: 'lan1', lanis_date: null },
      { id: 'e-art', user_id: UID, subject_id: 's-art', title: '', date: '2026-12-14', priority_manual: null, total_hours_manual: null, start_days_manual: null, external_id: null, lanis_date: null },
      { id: 'e-old', user_id: UID, subject_id: 's-math', title: 'Alt', date: '2026-11-01', priority_manual: null, total_hours_manual: null, start_days_manual: null, external_id: null, lanis_date: null },
    ],
    exam_topics: [{ id: 't1', user_id: UID, exam_id: 'e-math', title: 'Integrale', done: false, created_at: '2026-12-01T00:00:00Z' }],
    plan_settings: [{ user_id: UID, free_days_per_week: 1, daily_limit_min: 180 }],
    tasks: [
      { id: 'k1', user_id: UID, subject_id: 's-math', title: 'Aufgaben S. 12', minutes: null, date: '2026-12-09', done: false, external_id: null },
      { id: 'k2', user_id: UID, subject_id: 's-art', title: 'Skizze', minutes: 30, date: '2026-12-10', done: false, external_id: '12:34' },
      { id: 'k3', user_id: UID, subject_id: null, title: 'Eigene', minutes: null, date: '2026-12-09', done: false, external_id: 'own:abc' },
    ],
    focus_sessions: [
      { id: 'f1', user_id: UID, subject_id: 's-math', started_at: '2026-12-07T14:00:00Z', ended_at: '2026-12-07T14:25:00Z', minutes: 25 },
      { id: 'f2', user_id: UID, subject_id: 's-art', started_at: '2026-12-07T15:00:00Z', ended_at: '2026-12-07T15:20:00Z', minutes: 20 },
      { id: 'f3', user_id: UID, subject_id: 's-math', started_at: '2026-12-08T07:00:00Z', ended_at: '2026-12-08T07:25:00Z', minutes: 25 },
    ],
    daily_checkins: [{ user_id: UID, date: '2026-12-07', energy: 4, sleep_hours: 7.5 }],
    day_overrides: [],
    claude_plan_blocks: [],
    claude_changes: [],
    claude_suggestions: [],
    lanis_snapshots: [{ user_id: UID, kind: 'timetable', fetched_at: 'x', data: { validFrom: null, periods: [{ period: 1, start: '08:00', end: '08:45' }, { period: 2, start: '08:50', end: '09:35' }, { period: 3, start: '09:55', end: '10:40' }, { period: 4, start: '10:45', end: '11:30' }, { period: 7, start: '13:00', end: '13:45' }], lessons: [{ weekday: 1, period: 1, span: 1, start: '08:00', end: '08:45', abbr: 'M', room: 'A1' }, { weekday: 1, period: 4, span: 1, start: '10:45', end: '11:30', abbr: 'E', room: 'B2' }] } }],
    lesson_notes: [{ id: 'n1', user_id: UID, subject_id: 's-math', lesson_date: '2026-12-05', title: 'Integrale', summary: { thema: 'Integralrechnung', kernaussagen: ['Stammfunktion', 'Flächeninhalt'] } }],
    grades: [{ id: 'g1', user_id: UID, subject_id: 's-math', quarter: 'Q1', date: '2026-10-10', kind: 'exam', title: '', points: 10, weight: 2 }],
  };
};

let rpcId = 0;
const rpc = async (method, params, token = TOKEN, extra = {}) => {
  const path = token === null ? '/functions/v1/claude-mcp' : `/functions/v1/claude-mcp/${token}`;
  const r = await handler(new Request('http://x' + path, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), ...extra }));
  return [r.status, await r.json().catch(() => null)];
};
const call = async (name, args = {}) => {
  const [st, b] = await rpc('tools/call', { name, arguments: args });
  assert.equal(st, 200);
  const text = b.result.content[0].text;
  return b.result.isError ? { error: text } : JSON.parse(text);
};
const logs = () => tables.claude_changes;
let n = 0; const ok = (name) => console.log(`✓ ${++n}. ${name}`);

// --- Zugang ---
seed();
let [st, b] = await rpc('ping', {}, null); assert.equal(st, 401);
[st] = await rpc('ping', {}, 'zu-kurz'); assert.equal(st, 401);
[st] = await rpc('ping', {}, 'CLD-' + 'X'.repeat(40)); assert.equal(st, 401);
[st] = await rpc('ping', {}, 'x'.repeat(201)); assert.equal(st, 401);
assert.equal(state.hits.length, 0); assert.ok(state.queried.every((t) => t === 'claude_links'), 'vor der Prüfung nur die Verbindungen angefasst');
const g = await handler(new Request(`http://x/functions/v1/claude-mcp/${TOKEN}`, { method: 'GET' })); assert.equal(g.status, 405);
const o = await handler(new Request('http://x/', { method: 'OPTIONS' })); assert.equal(o.status, 204);
state.limited = true; [st] = await rpc('ping', {}); assert.equal(st, 429); state.limited = false;
[st, b] = await rpc('ping', {}); assert.equal(st, 200); assert.deepEqual(b.result, {});
assert.ok(tables.claude_links[0].last_used_at, 'letzte Benutzung gemerkt');
const viaHeader = await handler(new Request('http://x/functions/v1/claude-mcp', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })); assert.equal(viaHeader.status, 200);
ok('ohne oder mit falschem Code abgewiesen, nur POST, Grenze, Code auch im Header möglich');
tables.accounts[0].status = 'blocked'; [st, b] = await rpc('tools/call', { name: 'overview', arguments: {} }); assert.equal(st, 401); assert.equal(b.result, undefined);
tables.accounts = []; [st] = await rpc('ping', {}); assert.equal(st, 401); seed();
ok('gesperrtes oder fehlendes Konto: der Code gilt nicht mehr');

// --- Protokoll ---
seed();
[st, b] = await rpc('initialize', { protocolVersion: '2025-06-18' });
assert.equal(b.result.protocolVersion, '2025-06-18'); assert.equal(b.result.serverInfo.name, 'study-app');
assert.match(b.result.instructions, /NACHRANGIG/); assert.match(b.result.instructions, /ERST DANACH/); assert.match(b.result.instructions, /ausdrücklich/);
[st, b] = await rpc('initialize', { protocolVersion: '1999-01-01' }); assert.equal(b.result.protocolVersion, '2025-06-18');
const [, list] = await rpc('tools/list', {});
const tools = list.result.tools;
assert.equal(tools.length, 21);
const writers = tools.filter((t) => t.annotations.readOnlyHint === false).map((t) => t.name).sort();
assert.deepEqual(writers, ['change_exam', 'change_subject', 'change_tasks', 'change_topics', 'clear_plan', 'finish_block', 'reset_block', 'set_plan_days', 'set_plan_frame', 'start_block']);
for (const w of writers.filter((x) => !['start_block', 'finish_block'].includes(x))) assert.match(tools.find((t) => t.name === w).description, /ausdrücklich bestätigt/, w);
assert.ok(tools.every((t) => t.inputSchema.type === 'object' && !('run' in t) && !('write' in t)));
assert.deepEqual(tools.find((t) => t.name === 'get_app_suggestion').inputSchema.required, ['myPlanSummary']);
[st, b] = await rpc('nope', {}); assert.equal(b.error.code, -32601);
[st, b] = await rpc('tools/call', { name: 'gibt_es_nicht' }); assert.equal(b.error.code, -32602);
const note = await handler(new Request(`http://x/functions/v1/claude-mcp/${TOKEN}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })); assert.equal(note.status, 202);
const batch = await handler(new Request(`http://x/functions/v1/claude-mcp/${TOKEN}`, { method: 'POST', body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }]) }));
assert.equal((await batch.json()).length, 2);
const broken = await handler(new Request(`http://x/functions/v1/claude-mcp/${TOKEN}`, { method: 'POST', body: '{kaputt' })); assert.equal(broken.status, 400);
ok('MCP: initialize mit Rangfolge-Anweisung, 21 Werkzeuge (10 schreibend, nur start_block und finish_block ohne Bestätigung je Aufruf), Fehler, Benachrichtigung, Batch');

// --- overview ---
seed();
let r = await call('overview');
assert.equal(r.today, TODAY); assert.equal(r.weekday, 'Di'); assert.equal(r.mode, 'Schule');
assert.deepEqual(r.subjects.map((s) => s.name).sort(), ['Kunst', 'Mathe'], 'nur Fächer des Modus und des Nutzers');
assert.deepEqual(r.upcomingExams.map((e) => [e.id, e.daysLeft]), [['e-art', 6], ['e-math', 12]]);
assert.equal(r.upcomingExams.find((e) => e.id === 'e-math').topics.total, 1);
assert.equal(r.learnedToday, 25); assert.equal(r.subjects.find((s) => s.id === 's-math').learnedLast14DaysMin, 50);
assert.equal(r.tasks.openToday, 0); assert.equal(r.tasks.openLater, 3);
assert.deepEqual(r.planFrame.freeWeekdays, ['So']); assert.equal(r.appSuggestion.available, false);
assert.deepEqual(r.checkinsLast7Days, [{ date: '2026-12-07', energy: 4, sleepHours: 7.5 }]);
assert.ok(!JSON.stringify(r).includes(UID) && !JSON.stringify(r).includes('token'), 'keine Nutzer-Id und kein Code in der Ausgabe');
ok('overview: Modus, Fächer, Klausuren, Lernstand, Aufgaben, Rahmen, Energie, keine internen Ids');

// Studium: nur Module
seed(); tables.profiles[0].role = 'student_university';
r = await call('overview'); assert.equal(r.mode, 'Studium'); assert.deepEqual(r.subjects.map((s) => s.name), ['Analysis']);
r = await call('set_plan_days', { days: [{ date: '2026-12-09', blocks: [{ subjectId: 's-math', minutes: 30 }] }] }); assert.match(r.error, /Fach „s-math“ nicht gefunden/);
ok('Studium: nur Module sichtbar, Schulfächer nicht benutzbar');

// --- Lesen ---
seed();
r = await call('get_subjects'); assert.equal(r.subjects.length, 2);
r = await call('get_exams'); assert.deepEqual(r.exams.map((e) => e.id), ['e-art', 'e-math']); assert.equal(r.exams[1].fromLanis, true); assert.equal(r.exams[1].dateIsOwn, false);
r = await call('get_exams', { includePast: true }); assert.equal(r.exams.length, 3);
r = await call('get_tasks'); assert.deepEqual(r.tasks.map((t) => t.id).sort(), ['k1', 'k2', 'k3']); assert.equal(r.tasks.find((t) => t.id === 'k2').source, 'Lanis'); assert.equal(r.tasks.find((t) => t.id === 'k3').source, 'eigene Hausaufgabe');
r = await call('get_sessions', { days: 3 }); assert.deepEqual(r.days.map((d) => [d.date, d.minutes]), [['2026-12-06', 0], ['2026-12-07', 45], ['2026-12-08', 25]]);
r = await call('get_sessions', { days: 99 }); assert.match(r.error, /ganze Zahl von 1 bis 28/);
r = await call('get_schedule', { from: '2026-12-08', to: '2026-12-09' });
assert.equal(r.days[0].schoolUntil, '11:30'); assert.deepEqual(r.days[0].freePeriods.map((p) => p.period), [2, 3]); assert.equal(r.days[1].schoolUntil, null);
r = await call('get_schedule', { from: '2026-12-08', to: '2026-12-30' }); assert.match(r.error, /höchstens 21 Tage/);
r = await call('get_notes'); assert.equal(r.notes[0].topic, 'Integralrechnung');
r = await call('get_grades', { subjectId: 's-math' }); assert.equal(r.grades[0].points, 10);
r = await call('get_grades', { subjectId: 's-fremd' }); assert.match(r.error, /nicht gefunden/);
r = await call('get_plan'); assert.equal(r.days.length, 14); assert.equal(r.days[0].learnedMin, 25);
r = await call('get_plan', { from: '2026-12-08', to: '2027-06-01' }); assert.match(r.error, /91 Tage/);
r = await call('list_changes'); assert.deepEqual(r.changes, []);
ok('Lesewerkzeuge: Fächer, Klausuren, Aufgaben, Lernzeit, Stundenplan mit Freistunden, Notizen, Noten, Plan, Grenzen, fremde Fächer unsichtbar');

// --- Vorschlag der App: erst nach dem eigenen Plan ---
seed();
r = await call('get_app_suggestion', {}); assert.match(r.error, /EIGENEN Plan/);
r = await call('get_app_suggestion', { myPlanSummary: 'kurz' }); assert.match(r.error, /mindestens 30 Zeichen/);
const MINE = 'Mathe 45 min an Mo, Mi, Fr; Kunst 30 min am Donnerstag vor der Klausur.';
r = await call('get_app_suggestion', { myPlanSummary: MINE }); assert.equal(r.available, false); assert.match(r.message, /App einmal öffnen/);
tables.claude_suggestions = [{ user_id: UID, updated_at: 'x', changed_at: null, data: { version: 1, computedAt: '2026-12-08T09:00:00.000Z', today: TODAY, note: 'n', frame: {}, subjects: [{ name: 'Mathe', priority: 6 }], exams: [], days: [] } }];
r = await call('get_app_suggestion', { myPlanSummary: MINE });
assert.equal(r.available, true); assert.equal(r.stale, false); assert.equal(r.yourPlanWas, MINE); assert.equal(r.suggestion.subjects[0].priority, 6); assert.match(r.howToUse, /kritisch/);
tables.claude_suggestions[0].changed_at = '2026-12-08T09:30:00.000Z'; // die Function hat danach Daten geändert
r = await call('get_app_suggestion', { myPlanSummary: MINE }); assert.equal(r.stale, true); assert.match(r.staleNote, /App öffnen/);
r = await call('overview'); assert.equal(r.appSuggestion.stale, true);
tables.claude_suggestions[0].changed_at = null; tables.claude_suggestions[0].data.today = '2026-12-07';
r = await call('get_app_suggestion', { myPlanSummary: MINE }); assert.equal(r.stale, true, 'von gestern');
ok('App-Vorschlag: ohne eigene Planbeschreibung verweigert, danach mit Hinweis zum Hinterfragen, veraltet nach Änderung oder Tageswechsel');

// --- set_plan_days ---
seed();
const day = (date, blocks) => ({ date, blocks });
const m = (minutes, extra = {}) => ({ subjectId: 's-math', minutes, ...extra });
for (const [args, re] of [
  [{ days: [] }, /mindestens ein Tag/],
  [{ days: [day('2026-12-07', [m(30)])] }, /zu weit zurück/],
  [{ days: [day('2027-12-07', [m(30)])] }, /zu weit voraus/],
  [{ days: [day('2026-12-31', [m(30)]), day('2026-12-31', [m(30)])] }, /doppelt/],
  [{ days: [day('2026-12-09', [m(32)])] }, /Vielfaches von 5/],
  [{ days: [day('2026-12-09', [m(3)])] }, /ganze Zahl von 5 bis 480/],
  [{ days: [day('2026-12-09', [m(500)])] }, /ganze Zahl von 5 bis 480/],
  [{ days: [day('2026-12-09', [m(30.5)])] }, /ganze Zahl/],
  [{ days: [day('2026-12-09', [{ subjectId: 's-fremd', minutes: 30 }])] }, /nicht gefunden/],
  [{ days: [day('2026-12-09', [{ minutes: 30 }])] }, /nicht gefunden/],
  [{ days: [day('2026-12-09', [m(30, { examId: 'e-art' })])] }, /nicht von Mathe/],
  [{ days: [day('2026-12-09', [m(30, { examId: 'gibt-es-nicht' })])] }, /nicht gefunden/],
  [{ days: [day('2026-12-09', [m(30, { note: 'x'.repeat(301) })])] }, /höchstens 300 Zeichen/],
  [{ days: [day('2026-12-09', Array.from({ length: 13 }, () => m(5)))] }, /höchstens 12 Blöcke/],
  [{ days: [day('2026-12-09', [m(480), m(480)])] }, /zu viel/],
  [{ days: Array.from({ length: 61 }, (_, i) => day(`2027-01-${String((i % 28) + 1).padStart(2, '0')}`, [])) }, /höchstens 60 Tage/],
  ['kaputt', /mindestens ein Tag/],
]) { r = await call('set_plan_days', typeof args === 'string' ? {} : args); assert.match(r.error, re, JSON.stringify(args).slice(0, 80)); }
assert.equal(tables.claude_plan_blocks.length, 0); assert.equal(logs().length, 0); ok('set_plan_days: alle ungültigen Eingaben abgelehnt, nichts geschrieben, nichts protokolliert');

seed();
r = await call('set_plan_days', { days: [day('2026-12-09', [m(45, { examId: 'e-math', note: 'Integrale, Aufgaben 5 bis 8' }), { subjectId: 's-art', minutes: 30 }]), day('2026-12-13', [m(200)]), day('2026-12-10', [])] });
assert.equal(r.saved, true); assert.equal(r.blocks, 3); assert.equal(r.replacedBlocks, 0);
assert.deepEqual(r.days, [{ date: '2026-12-09', weekday: 'Mi', plannedMin: 75 }, { date: '2026-12-10', weekday: 'Do', plannedMin: 0 }, { date: '2026-12-13', weekday: 'So', plannedMin: 200 }]);
assert.ok(r.warnings.some((w) => /2026-12-13.*Tageslimit/.test(w)) && r.warnings.some((w) => /2026-12-13.*lernfrei/.test(w)), 'Limit und lernfreier Sonntag gemeldet');
assert.equal(tables.claude_plan_blocks.length, 3); assert.ok(tables.claude_plan_blocks.every((x) => x.user_id === UID && /^[0-9a-f-]{36}$/.test(x.id)));
assert.equal(tables.claude_plan_blocks.find((x) => x.minutes === 45).note, 'Integrale, Aufgaben 5 bis 8'); assert.equal(tables.claude_plan_blocks.find((x) => x.minutes === 30).exam_id, null);
assert.equal(logs().length, 1); assert.equal(logs()[0].tool, 'set_plan_days'); assert.match(logs()[0].summary, /3 Tage.*275 min in 3 Blöcken/);
assert.deepEqual(logs()[0].undo, [{ table: 'claude_plan_blocks', delete: tables.claude_plan_blocks.map((x) => ({ id: x.id })) }]);
ok('set_plan_days: Blöcke geschrieben, Warnungen für Limit und lernfreien Tag, Protokoll mit Rückgängig (Blöcke löschen)');

// Tag ersetzen: alter Stand geht ins Rückgängig
const firstIds = tables.claude_plan_blocks.map((x) => x.id);
r = await call('set_plan_days', { days: [day('2026-12-09', [{ subjectId: 's-art', minutes: 60 }])] });
assert.equal(r.replacedBlocks, 2); assert.equal(tables.claude_plan_blocks.filter((x) => x.date === '2026-12-09').length, 1);
assert.equal(tables.claude_plan_blocks.filter((x) => x.date === '2026-12-13').length, 1, 'nicht genannte Tage bleiben');
const lastUndo = logs()[1].undo[0];
assert.equal(lastUndo.table, 'claude_plan_blocks'); assert.equal(lastUndo.upsert.length, 2); assert.ok(lastUndo.upsert.every((x) => firstIds.includes(x.id) && !('user_id' in x)), 'alter Stand ohne user_id');
assert.equal(lastUndo.delete.length, 1);
// Einen Tag leeren
r = await call('set_plan_days', { days: [day('2026-12-09', [])] }); assert.equal(r.blocks, 0); assert.equal(r.replacedBlocks, 1); assert.deepEqual(logs()[2].undo[0].delete, undefined);
ok('set_plan_days: ersetzt nur die genannten Tage, alter Stand im Rückgängig ohne user_id, leere Tage räumen auf');

// Schreibfehler: alter Stand kommt zurück
seed(); await call('set_plan_days', { days: [day('2026-12-09', [m(30)])] });
const before = JSON.stringify(tables.claude_plan_blocks);
state.fail = { table: 'claude_plan_blocks', op: 'insert', times: 1 };
r = await call('set_plan_days', { days: [day('2026-12-09', [m(60)])] }); assert.match(r.error, /^Datenbankfehler/);
assert.equal(JSON.stringify(tables.claude_plan_blocks), before, 'alter Stand wiederhergestellt'); assert.equal(logs().length, 1);
ok('set_plan_days: scheitert das Schreiben, bleibt der alte Plan');

// Blockgrenze
seed(); tables.claude_plan_blocks = Array.from({ length: 599 }, (_, i) => ({ id: 'b' + i, user_id: UID, date: '2026-12-30', subject_id: 's-math', exam_id: null, minutes: 5, note: '' }));
r = await call('set_plan_days', { days: [day('2026-12-09', [m(5), m(5)])] }); assert.match(r.error, /Zu viele Blöcke/);
r = await call('set_plan_days', { days: [day('2026-12-30', [m(5), m(5)])] }); assert.equal(r.saved, true, 'Ersetzen eines vollen Tages zählt nicht doppelt');
ok('set_plan_days: Grenze von 600 Blöcken je Konto');

// Fremde Blöcke bleiben unberührt
seed(); tables.claude_plan_blocks = [{ id: 'fremd', user_id: OTHER, date: '2026-12-09', subject_id: 's-fremd', exam_id: null, minutes: 30, note: '' }];
await call('set_plan_days', { days: [day('2026-12-09', [m(30)])] }); r = await call('clear_plan', { from: '2026-12-09' });
assert.ok(tables.claude_plan_blocks.some((x) => x.id === 'fremd'), 'Blöcke eines anderen Kontos nie angefasst');
ok('Blöcke anderer Konten werden weder ersetzt noch gelöscht');

// --- clear_plan ---
seed(); await call('set_plan_days', { days: [day('2026-12-09', [m(30)]), day('2026-12-10', [m(30)]), day('2026-12-12', [m(30)])] });
r = await call('clear_plan', { from: '2026-12-09', to: '2026-12-10' }); assert.equal(r.cleared, 2); assert.equal(tables.claude_plan_blocks.length, 1);
assert.equal(logs()[1].undo[0].upsert.length, 2);
r = await call('clear_plan', { from: '2026-12-09' }); assert.match(r.error, /nichts im Plan/);
r = await call('clear_plan', { from: '2026-12-01' }); assert.match(r.error, /zu weit zurück/);
r = await call('clear_plan', { from: '2026-12-10', to: '2026-12-09' }); assert.match(r.error, /nicht vor from/);
ok('clear_plan: löscht den Zeitraum, Rückgängig stellt die Blöcke wieder her, Vergangenheit geschützt');

// --- set_plan_frame ---
seed();
r = await call('set_plan_frame', {}); assert.match(r.error, /Nichts zu ändern/);
r = await call('set_plan_frame', { dailyLimitMin: 10 }); assert.match(r.error, /30 bis 600/);
r = await call('set_plan_frame', { freeDaysPerWeek: 3 }); assert.match(r.error, /0 bis 2/);
r = await call('set_plan_frame', { dailyLimitMin: 120, freeDaysPerWeek: 2 });
assert.equal(r.saved, true); assert.deepEqual(tables.plan_settings, [{ user_id: UID, free_days_per_week: 2, daily_limit_min: 120 }]);
assert.deepEqual(logs()[0].undo, [{ table: 'plan_settings', upsert: [{ free_days_per_week: 1, daily_limit_min: 180 }] }]);
assert.ok(tables.claude_suggestions[0].changed_at, 'Vorschlag als veraltet markiert');
r = await call('set_plan_frame', { dayCapacities: [{ date: '2026-12-10', minutes: 0 }, { date: '2026-12-11', minutes: 60 }] });
assert.deepEqual(tables.day_overrides.map((x) => [x.date, x.capacity_min]), [['2026-12-10', 0], ['2026-12-11', 60]]);
assert.deepEqual(logs()[1].undo, [{ table: 'day_overrides', delete: [{ date: '2026-12-10' }, { date: '2026-12-11' }] }]);
r = await call('set_plan_frame', { dayCapacities: [{ date: '2026-12-10', minutes: 90 }, { date: '2026-12-11', minutes: null }] });
assert.deepEqual(tables.day_overrides.map((x) => [x.date, x.capacity_min]), [['2026-12-10', 90]]);
assert.deepEqual(logs()[2].undo, [{ table: 'day_overrides', upsert: [{ date: '2026-12-10', capacity_min: 0 }, { date: '2026-12-11', capacity_min: 60 }] }]);
r = await call('set_plan_frame', { dayCapacities: [{ date: '2026-12-10', minutes: 0 }, { date: '2026-12-10', minutes: 5 }] }); assert.match(r.error, /doppelt/);
ok('set_plan_frame: Limit, lernfreie Tage und Tageskapazitäten mit Rückgängig, Vorschlag als veraltet markiert');
seed(); tables.plan_settings = [];
await call('set_plan_frame', { dailyLimitMin: 90 }); assert.deepEqual(logs()[0].undo, [{ table: 'plan_settings', upsert: [{ free_days_per_week: 1, daily_limit_min: 180 }] }], 'ohne Zeile gelten die Standardwerte zum Zurücksetzen');
ok('set_plan_frame: ohne vorhandene Zeile setzt Rückgängig die Standardwerte');

// --- change_tasks ---
seed();
r = await call('change_tasks', {}); assert.match(r.error, /Nichts zu tun/);
r = await call('change_tasks', { add: [{ title: '', date: '2026-12-09' }] }); assert.match(r.error, /Text fehlt/);
r = await call('change_tasks', { add: [{ title: 'x', date: '2026-11-01' }] }); assert.match(r.error, /zu weit zurück/);
r = await call('change_tasks', { add: [{ title: 'x', date: '2026-12-09', subjectId: 's-fremd' }] }); assert.match(r.error, /nicht gefunden/);
r = await call('change_tasks', { update: [{ id: 'gibt-es-nicht', done: true }] }); assert.match(r.error, /nicht gefunden/);
r = await call('change_tasks', { update: [{ id: 'k2', title: 'neu' }] }); assert.match(r.error, /Lanis ändert Claude nicht/);
r = await call('change_tasks', { remove: ['k2'] }); assert.match(r.error, /kommt aus Lanis/);
r = await call('change_tasks', { update: [{ id: 'k1', done: 'ja' }] }); assert.match(r.error, /true oder false/);
r = await call('change_tasks', { update: [{ id: 'k1', done: true }], remove: ['k1'] }); assert.match(r.error, /steht in update und remove/);
r = await call('change_tasks', { add: Array.from({ length: 41 }, () => ({ title: 'x', date: '2026-12-09' })) }); assert.match(r.error, /Höchstens 40/);
assert.equal(tables.tasks.length, 3); assert.equal(logs().length, 0);
r = await call('change_tasks', { add: [{ title: 'Vokabeln Unit 5', date: '2026-12-10', subjectId: 's-art', minutes: 20 }], update: [{ id: 'k1', done: true, date: '2026-12-11' }, { id: 'k2', done: true }], remove: ['k3'] });
assert.equal(r.saved, true); assert.equal(r.added.length, 1); assert.equal(r.changed, 2); assert.equal(r.removed, 1);
assert.equal(tables.tasks.length, 3); assert.ok(tables.tasks.some((t) => t.title === 'Vokabeln Unit 5' && t.user_id === UID && t.done === false));
assert.deepEqual(tables.tasks.find((t) => t.id === 'k1'), { id: 'k1', user_id: UID, subject_id: 's-math', title: 'Aufgaben S. 12', minutes: null, date: '2026-12-11', done: true, external_id: null });
assert.equal(tables.tasks.find((t) => t.id === 'k2').done, true); assert.ok(!tables.tasks.some((t) => t.id === 'k3'));
const tu = logs()[0].undo[0]; assert.equal(tu.table, 'tasks'); assert.equal(tu.delete.length, 1); assert.deepEqual(tu.upsert.map((x) => x.id).sort(), ['k1', 'k2', 'k3']); assert.ok(tu.upsert.every((x) => !('user_id' in x)));
assert.equal(tu.upsert.find((x) => x.id === 'k1').done, false, 'Rückgängig hat den alten Stand');
ok('change_tasks: anlegen, ändern, löschen, Lanis-Aufgaben geschützt, Rückgängig mit altem Stand');

// --- change_exam ---
seed();
r = await call('change_exam', { id: 'e-fremd' }); assert.match(r.error, /nicht gefunden/);
r = await call('change_exam', { id: 'e-math' }); assert.match(r.error, /Nichts zu ändern/);
r = await call('change_exam', { id: 'e-math', date: '2026-12-01' }); assert.match(r.error, /zu weit zurück/);
r = await call('change_exam', { id: 'e-math', priority: 11 }); assert.match(r.error, /1 bis 10/);
r = await call('change_exam', { id: 'e-math', totalHours: -1 }); assert.match(r.error, /0 bis 200/);
r = await call('change_exam', { id: 'e-math', startDaysBefore: 0 }); assert.match(r.error, /1 bis 365/);
r = await call('change_exam', { id: 'e-math', date: '2026-12-22', priority: 8, totalHours: 12, startDaysBefore: 10 });
assert.equal(r.saved, true); const em = tables.exams.find((e) => e.id === 'e-math');
assert.equal(em.date, '2026-12-22'); assert.equal(em.lanis_date, '2026-12-20', 'altes Datum als Lanis-Datum gemerkt, damit der eigene Termin gilt');
assert.deepEqual([em.priority_manual, em.total_hours_manual, em.start_days_manual], [8, 12, 10]);
assert.equal(logs()[0].undo[0].upsert[0].date, '2026-12-20'); assert.ok(!('user_id' in logs()[0].undo[0].upsert[0]));
assert.ok(tables.claude_suggestions[0].changed_at);
r = await call('get_exams'); assert.equal(r.exams.find((e) => e.id === 'e-math').dateIsOwn, true);
await call('change_exam', { id: 'e-math', priority: null, totalHours: null, startDaysBefore: null }); const em2 = tables.exams.find((e) => e.id === 'e-math'); assert.deepEqual([em2.priority_manual, em2.total_hours_manual, em2.start_days_manual], [null, null, null]);
await call('change_exam', { id: 'e-art', date: '2026-12-15' }); assert.equal(tables.exams.find((e) => e.id === 'e-art').lanis_date, null, 'ohne Lanis-Herkunft kein Lanis-Datum');
ok('change_exam: Termin, Priorität, Gesamtzeit und Vorlauf, eigener Termin vor Lanis, Rückgängig ohne user_id');

// --- change_topics ---
seed();
r = await call('change_topics', { examId: 'e-math' }); assert.match(r.error, /Nichts zu tun/);
r = await call('change_topics', { examId: 'e-math', remove: ['t-fremd'] }); assert.match(r.error, /gehört nicht zu dieser Klausur/);
r = await call('change_topics', { examId: 'e-math', add: ['Integrale', 'Ableitungen', 'ableitungen', 'Wachstum'], setDone: [{ id: 't1', done: true }] });
assert.equal(r.saved, true); assert.deepEqual(r.added.map((x) => x.title), ['Ableitungen', 'Wachstum'], 'Doppelte (auch anders geschrieben) übersprungen');
assert.equal(tables.exam_topics.length, 3); assert.equal(tables.exam_topics.find((t) => t.id === 't1').done, true);
const topu = logs()[0].undo[0]; assert.equal(topu.delete.length, 2); assert.equal(topu.upsert[0].done, false);
r = await call('change_topics', { examId: 'e-math', add: ['Integrale'] }); assert.equal(r.saved, false);
r = await call('change_topics', { examId: 'e-math', remove: ['t1'] }); assert.equal(tables.exam_topics.length, 2);
ok('change_topics: hinzufügen ohne Doppelte, abhaken, entfernen, Rückgängig');

// --- change_subject ---
seed();
r = await call('change_subject', { id: 's-fremd', points: 3 }); assert.match(r.error, /nicht gefunden/);
r = await call('change_subject', { id: 's-art', points: 16 }); assert.match(r.error, /0 bis 15/);
r = await call('change_subject', { id: 's-art', difficulty: 6 }); assert.match(r.error, /1 bis 5/);
r = await call('change_subject', { id: 's-art', type: 'x' }); assert.match(r.error, /problems, knowledge oder writing/);
r = await call('change_subject', { id: 's-math', status: 'dropped' }); assert.match(r.error, /nicht abwählen/);
r = await call('change_subject', { id: 's-art' }); assert.match(r.error, /Nichts zu ändern/);
r = await call('change_subject', { id: 's-art', points: null, difficulty: 2, status: 'drop_q3' }); assert.equal(r.saved, true);
assert.deepEqual([tables.subjects[1].points, tables.subjects[1].difficulty, tables.subjects[1].status], [null, 2, 'drop_q3']);
assert.deepEqual(logs()[0].undo[0].upsert[0].points, 14); assert.ok(!('user_id' in logs()[0].undo[0].upsert[0])); assert.ok(tables.claude_suggestions[0].changed_at);
ok('change_subject: Note, Schwierigkeit, Fachtyp, Status, Leistungskurs nicht abwählbar, Rückgängig');

// --- Beta Block-Zeiten ---
const at = (iso) => { globalThis.__fnNow = () => Date.parse(iso); };
const BASE = '2026-12-08T10:00:00Z';
seed();
r = await call('overview'); assert.equal(r.blockTimes.enabled, false);
r = await call('set_plan_days', { days: [{ date: TODAY, blocks: [{ subjectId: 's-math', minutes: 60, start: '16:00' }] }] }); assert.match(r.error, /Beta/);
r = await call('start_block', { blockId: 'x' }); assert.match(r.error, /ausgeschaltet/);
r = await call('finish_block', { blockId: 'x', minutes: 10 }); assert.match(r.error, /ausgeschaltet/);
r = await call('set_plan_days', { days: [{ date: TODAY, blocks: [{ subjectId: 's-math', minutes: 60 }] }] }); assert.equal(r.saved, true); assert.equal(r.blockIds, undefined);
r = await call('get_plan', { from: TODAY, to: TODAY }); assert.equal(r.days[0].balance, undefined); assert.equal(r.days[0].blocks[0].status, undefined);
ok('Beta aus: keine Uhrzeiten, kein Starten und Beenden, keine Bilanz in der Ausgabe');

seed(); tables.plan_settings[0].claude_times = true;
r = await call('overview'); assert.equal(r.blockTimes.enabled, true); assert.match(r.blockTimes.nowBerlin, /^11:00$/);
r = await call('set_plan_days', { days: [{ date: TODAY, blocks: [{ subjectId: 's-math', minutes: 60, start: '25:00' }] }] }); assert.match(r.error, /HH:MM/);
r = await call('set_plan_days', { days: [{ date: TODAY, blocks: [{ subjectId: 's-math', minutes: 60, start: '16:00', note: 'Integrale' }, { subjectId: 's-art', minutes: 30, start: '16:30' }] }] });
assert.equal(r.saved, true); assert.ok(r.warnings.some((w) => /überschneiden/.test(w))); assert.equal(r.blockIds.length, 2);
const [mathId, artId] = [r.blockIds.find((x) => x.subject === 'Mathe').id, r.blockIds.find((x) => x.subject === 'Kunst').id];
assert.equal(tables.claude_plan_blocks.find((x) => x.id === mathId).start_time, '16:00');
r = await call('get_plan', { from: TODAY, to: TODAY });
assert.deepEqual(r.days[0].balance, { balanceMin: 0, done: 0, running: 0, open: 2 }); assert.equal(r.days[0].blocks.find((x) => x.id === mathId).startTime, '16:00');
ok('Beta an: Uhrzeit wird geprüft und gespeichert, Überschneidung gewarnt, Ids und Bilanz in der Ausgabe');

// 60 min geplant, 70 gebraucht: 10 min im Minus
at(BASE);
r = await call('start_block', { blockId: mathId }); assert.equal(r.saved, true); assert.equal(r.block.status, 'läuft');
r = await call('start_block', { blockId: mathId }); assert.equal(r.alreadyRunning, true); assert.equal(tables.claude_plan_blocks.find((x) => x.id === mathId).started_at, '2026-12-08T10:00:00.000Z');
at('2026-12-08T11:10:00Z');
r = await call('finish_block', { blockId: mathId });
assert.equal(r.saved, true); assert.equal(r.actualMin, 70); assert.equal(r.deltaMin, -10); assert.match(r.verdict, /10 min länger/); assert.equal(r.minutesSource, 'gemessen');
assert.deepEqual(r.dayBalance, { date: TODAY, balanceMin: -10, done: 1, running: 0, open: 1 }); assert.equal(r.countedAs, 'lernzeit');
const ses = tables.focus_sessions.find((x) => x.id === `cb:${mathId}`); assert.equal(ses.minutes, 70); assert.equal(ses.subject_id, 's-math'); assert.equal(ses.started_at, '2026-12-08T10:00:00.000Z');
const fin = logs().find((c) => c.tool === 'finish_block'); assert.deepEqual(fin.undo.map((u) => u.table), ['claude_plan_blocks', 'focus_sessions']); assert.deepEqual(fin.undo[1].delete, [{ id: `cb:${mathId}` }]); assert.ok(!('user_id' in fin.undo[0].upsert[0]));
r = await call('finish_block', { blockId: mathId }); assert.match(r.error, /schon fertig/);
ok('Block starten und beenden: 60 min geplant, 70 gebraucht = 10 min Minus, Lernzeit eingetragen, Rückgängig');

// 30 min geplant, 25 gebraucht: 5 min im Plus, Tagesbilanz zusammen -5, Pause wird abgezogen
at('2026-12-08T11:10:00Z'); await call('start_block', { blockId: artId });
at('2026-12-08T11:45:00Z'); r = await call('finish_block', { blockId: artId, pauseMin: 10 });
assert.equal(r.actualMin, 25); assert.equal(r.deltaMin, 5); assert.match(r.verdict, /5 min schneller/); assert.equal(r.dayBalance.balanceMin, -5); assert.equal(r.dayBalance.done, 2);
r = await call('overview'); assert.equal(r.blockTimes.today.balance.balanceMin, -5);
ok('Plus und Minus über den Tag addiert, Pause abgezogen');

// gesperrte Blöcke bleiben, wenn der Tag neu gesetzt wird
at(BASE);
r = await call('set_plan_days', { days: [{ date: TODAY, blocks: [{ subjectId: 's-art', minutes: 20 }] }] });
assert.equal(r.saved, true); assert.ok(r.warnings.some((w) => /unverändert/.test(w))); assert.equal(r.replacedBlocks, 0);
assert.equal(tables.claude_plan_blocks.filter((x) => x.date === TODAY).length, 3); assert.equal(tables.claude_plan_blocks.find((x) => x.id === mathId).actual_minutes, 70);
assert.equal(r.days[0].plannedMin, 110);
ok('Fertige und laufende Blöcke bleiben beim Neusetzen des Tages, zählen zur Tagessumme');

// unglaubhafte Messung: nichts speichern, nach der echten Zeit fragen
seed(); tables.plan_settings[0].claude_times = true; at(BASE);
r = await call('set_plan_days', { days: [{ date: TODAY, blocks: [{ subjectId: 's-math', minutes: 60 }, { subjectId: 's-art', minutes: 30 }] }] });
assert.equal(r.saved, true); const [b1, b2] = tables.claude_plan_blocks.map((x) => x.id);
await call('start_block', { blockId: b1 });
at('2026-12-08T15:00:00Z'); r = await call('finish_block', { blockId: b1 });
assert.equal(r.saved, false); assert.equal(r.needsMinutes, true); assert.equal(r.measuredMin, 300); assert.equal(tables.claude_plan_blocks.find((x) => x.id === b1).finished_at, undefined);
r = await call('finish_block', { blockId: b1, minutes: 90 }); assert.equal(r.saved, true); assert.equal(r.minutesSource, 'genannt'); assert.equal(r.deltaMin, -30);
r = await call('finish_block', { blockId: b2 }); assert.match(r.error, /nicht gestartet/);
r = await call('finish_block', { blockId: b2, minutes: 9999 }); assert.match(r.error, /minutes/);
r = await call('finish_block', { blockId: b2, minutes: 30 }); assert.equal(r.saved, true); assert.equal(r.deltaMin, 0); assert.match(r.verdict, /genau/);
ok('Unglaubhafte Messung wird nicht gespeichert (fragt nach der echten Zeit), Minuten von Hand, nicht gestartet');

// App-Timer lief parallel: nie doppelt als Lernzeit zählen
seed(); tables.plan_settings[0].claude_times = true; at(BASE);
await call('set_plan_days', { days: [{ date: TODAY, blocks: [{ subjectId: 's-math', minutes: 30 }] }] });
const pid = tables.claude_plan_blocks[0].id; await call('start_block', { blockId: pid });
tables.focus_sessions.push({ id: 'timer1', user_id: UID, subject_id: 's-math', started_at: '2026-12-08T10:05:00.000Z', ended_at: '2026-12-08T10:30:00.000Z', minutes: 25 });
at('2026-12-08T10:35:00Z'); r = await call('finish_block', { blockId: pid });
assert.equal(r.countedAs, 'timer_lief_parallel'); assert.equal(r.actualMin, 35); assert.ok(!tables.focus_sessions.some((x) => x.id === `cb:${pid}`)); assert.deepEqual(logs().find((c) => c.tool === 'finish_block').undo.map((u) => u.table), ['claude_plan_blocks']);
ok('Lief der App-Timer parallel, zählt die Zeit nur einmal als Lernzeit');

// Zurücksetzen, nur heute starten
seed(); tables.plan_settings[0].claude_times = true; at(BASE);
await call('set_plan_days', { days: [{ date: TODAY, blocks: [{ subjectId: 's-math', minutes: 30 }] }, { date: '2026-12-09', blocks: [{ subjectId: 's-art', minutes: 30 }] }] });
const today1 = tables.claude_plan_blocks.find((x) => x.date === TODAY).id; const morrow = tables.claude_plan_blocks.find((x) => x.date === '2026-12-09').id;
r = await call('start_block', { blockId: morrow }); assert.match(r.error, /Nur Blöcke von heute/);
r = await call('start_block', { blockId: 'gibt-es-nicht' }); assert.match(r.error, /nicht gefunden/);
r = await call('reset_block', { blockId: today1 }); assert.match(r.error, /nie gestartet/);
await call('start_block', { blockId: today1 }); at('2026-12-08T10:20:00Z'); await call('finish_block', { blockId: today1 });
assert.ok(tables.focus_sessions.some((x) => x.id === `cb:${today1}`));
r = await call('reset_block', { blockId: today1 }); assert.equal(r.saved, true);
const rb = tables.claude_plan_blocks.find((x) => x.id === today1); assert.equal(rb.started_at, null); assert.equal(rb.finished_at, null); assert.equal(rb.actual_minutes, null);
assert.ok(!tables.focus_sessions.some((x) => x.id === `cb:${today1}`)); assert.deepEqual(logs().find((c) => c.tool === 'reset_block').undo.map((u) => u.table), ['claude_plan_blocks', 'focus_sessions']);
// Studium-Fach und fremder Block sind nicht erreichbar
tables.claude_plan_blocks.push({ id: 'fremd', user_id: OTHER, date: TODAY, subject_id: 's-fremd', minutes: 30, note: '' });
r = await call('start_block', { blockId: 'fremd' }); assert.match(r.error, /nicht gefunden/);
at(BASE);
ok('Zurücksetzen entfernt auch die Lernzeit, nur Blöcke von heute, fremde Blöcke unerreichbar');

// --- Fehler und Protokoll ---
seed(); state.fail = { table: 'exams', op: 'select' };
r = await call('get_exams'); assert.equal(r.error, 'Datenbankfehler: kaputt');
seed(); state.fail = { table: 'profiles', op: 'select' };
[st, b] = await rpc('tools/call', { name: 'overview', arguments: {} }); assert.equal(b.result.isError, true); assert.equal(b.result.content[0].text, 'Die Daten konnten nicht geladen werden.');
seed(); state.fail = { table: 'claude_changes', op: 'insert' };
r = await call('clear_plan', { from: '2026-12-09' }); assert.match(r.error, /nichts im Plan/);
await call('set_plan_days', { days: [day('2026-12-09', [m(30)])] }); state.fail = { table: 'claude_changes', op: 'insert' };
r = await call('clear_plan', { from: '2026-12-09' }); assert.equal(r.cleared, 1); assert.match(r.warnings[0], /Protokoll konnte nicht geschrieben/);
seed(); await call('set_plan_days', { days: [day('2026-12-09', [m(30)])] });
tables.claude_changes.push({ user_id: UID, created_at: '2026-10-01T00:00:00Z', tool: 'alt', summary: 'alt', undo: null, undone_at: null });
await call('set_plan_days', { days: [day('2026-12-10', [m(30)])] }); assert.ok(!tables.claude_changes.some((c) => c.tool === 'alt'), 'alte Einträge aufgeräumt');
r = await call('list_changes'); assert.equal(r.changes.length, 2); assert.equal(r.changes[0].tool, 'set_plan_days');
ok('Fehler: Datenbankfehler ohne Einzelheiten, Protokollfehler als Warnung, alte Einträge aufgeräumt');

// --- Schulferien ---
seed();
tables.profiles[0].federal_state = 'Hessen';
r = await call('overview'); assert.equal(r.holidays.current, null); assert.deepEqual(r.holidays.upcoming[0], { name: 'Weihnachtsferien', from: '2026-12-23', to: '2027-01-12' });
r = await call('get_schedule', { from: '2026-12-22', to: '2026-12-29' });
assert.equal(r.days[0].holiday, undefined); assert.equal(r.days[0].lessons.length, 2); // Dienstag vor den Ferien
assert.equal(r.days[7].holiday, 'Weihnachtsferien'); assert.equal(r.days[7].lessons.length, 0); assert.equal(r.days[7].freePeriods.length, 0); // Dienstag in den Ferien
r = await call('get_plan', { from: '2026-12-22', to: '2026-12-23' }); assert.equal(r.days[0].holiday, undefined); assert.equal(r.days[1].holiday, 'Weihnachtsferien');
tables.profiles[0].federal_state = 'Bayern';
r = await call('overview'); assert.deepEqual(r.holidays.upcoming, []);
ok('Schulferien: Übersicht, Stundenplan und Plan markieren Ferientage, ohne Unterricht, nur für Hessen');

// --- feste Termine aus der Daily App ---
seed();
tables.profiles[0].federal_state = 'Hessen';
tables['daily.trips'] = [
  { user_id: UID, title: 'Nachhilfe', origin: 'Geheimweg 1', destination: 'Geheimweg 2', arrive_at: '16:00:00', end_at: '17:00:00', weekdays: [2], trip_date: null, school_only: true },
  { user_id: UID, title: 'Training', arrive_at: '18:00:00', end_at: null, weekdays: [2], trip_date: null, school_only: false },
  { user_id: UID, title: 'Kurs', arrive_at: '19:00:00', end_at: null, weekdays: [2], trip_date: null, school_only: false, starts_on: '2027-01-05', ends_on: null, skip_dates: [] },
  { user_id: OTHER, title: 'Fremd', arrive_at: '08:00:00', end_at: null, weekdays: [2], trip_date: null, school_only: false },
];
r = await call('get_schedule', { from: '2026-12-22', to: '2026-12-29' });
assert.deepEqual(r.days[0].routines, [{ title: 'Nachhilfe', from: '16:00', to: '17:00' }, { title: 'Training', from: '18:00' }]);
assert.deepEqual(r.days[7].routines, [{ title: 'Training', from: '18:00' }]); // Ferien: der Schul-Termin fällt aus
r = await call('get_plan', { from: '2026-12-22', to: '2026-12-22' }); assert.equal(r.days[0].routines.length, 2);
assert.ok(!JSON.stringify(r).includes('Geheimweg'), 'keine Adressen');
ok('Termine aus der Daily App: je Tag in Stundenplan und Plan, ohne Adressen und fremde Konten, Schul-Termine nicht in den Ferien');

// --- fremde Daten und Geheimnisse ---
seed();
const all = JSON.stringify(await Promise.all(['overview', 'get_subjects', 'get_exams', 'get_tasks', 'get_plan', 'get_schedule', 'get_notes', 'get_grades', 'list_changes'].map((t) => call(t))));
assert.ok(!all.includes('Fremd') && !all.includes(OTHER) && !all.includes(HASH) && !all.includes('service'), 'nichts von fremden Konten, keine Hashes, keine Schlüssel');
ok('keine Daten anderer Konten, keine Hashes oder Schlüssel in irgendeiner Ausgabe');

// Optional: alle Rückgängig-Daten ablegen, damit sich prüfen lässt, dass die Web-App sie liest (readUndo in packages/core)
if (process.env.CLAUDE_UNDO_DUMP) { dumped.push(...tables.claude_changes); (await import('node:fs')).writeFileSync(process.env.CLAUDE_UNDO_DUMP, JSON.stringify(dumped.map((c) => c.undo).filter(Boolean))); }
