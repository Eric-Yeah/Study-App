// Supabase Edge Function (Deno): MCP-Server (Streamable HTTP, zustandslos, JSON-RPC) für die Study App.
// Claude (claude.ai oder die Claude-App, eigener Connector) liest damit Erics Daten und schreibt nach seiner Bestätigung im Chat den Lernplan
// und einige Einstellungen in die App. Das Gegenstück zur Overload-Anbindung, aber ohne Inbox: Die Daten der Study App liegen unverschlüsselt
// in Supabase und sind live synchron, die Function schreibt deshalb direkt (service_role) und führt ein Protokoll mit Rückgängig-Daten.
//
// WICHTIG: Beim Deployen "Verify JWT" AUSSCHALTEN (npx supabase functions deploy claude-mcp --no-verify-jwt). Claude schickt keinen Supabase-Schlüssel.
// Der Zugang ist die Adresse mit dem Verbindungscode: https://<projekt>.supabase.co/functions/v1/claude-mcp/CLD-... (Einstellungen → Claude in der App).
// Der Code wird nur als SHA-256-Hash mit claude_links.token_hash verglichen, höchstens CONFIG.claude.maxRequestsPerHour Aufrufe je Verbindung und Stunde.
//
// Rangfolge des Plans (wichtig, steht auch in INSTRUCTIONS): Claude macht ZUERST seinen eigenen Plan, DANN liest er den Vorschlag der App
// (get_app_suggestion, verlangt eine Zusammenfassung des eigenen Plans) und stellt ihn Eric daneben. Geschrieben wird erst nach Erics Ja.
//
// Nie lesbar oder änderbar: Konto, Passwort, Lanis-Zugang, Dateien, Karteikarten, Klausurkorrekturen, Admin- und Gerätedaten.
// Alle Grenzen stehen in CONFIG.claude (_shared/config.ts, Quelle packages/core/src/config.ts).

import { createClient } from 'npm:@supabase/supabase-js@2';
import { isActiveAccount } from '../_shared/activeAccount.ts';
import { CONFIG } from '../_shared/config.ts';

const C = CONFIG.claude;
const VERSION = '1.1.0';
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TOUCH_EVERY_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
const MAX_DAY_MIN = 720; // mehr als 12 Stunden an einem Tag gibt es nicht

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, x-client-info, apikey',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS, DELETE',
};
const reply = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { ...CORS, ...(body === null ? {} : { 'Content-Type': 'application/json' }), 'Cache-Control': 'no-store' },
  });

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

class UserError extends Error {}
function bad(msg: string): never {
  throw new UserError(msg);
}

/* ---------- Hilfen ---------- */

const isDate = (s: unknown): s is string => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const berlinDate = (ms: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const addDays = (iso: string, n: number): string => new Date(Date.parse(iso + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
const weekday = (iso: string): string => WEEKDAYS[new Date(iso + 'T00:00:00Z').getUTCDay()];
const dayDiff = (from: string, to: string): number => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / DAY_MS);
const obj = (x: unknown): Row => (typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Row) : {});
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const str = (x: unknown, max: number, what: string, min = 1): string => {
  const s = typeof x === 'string' ? x.trim() : '';
  if (s.length < min) bad(`${what}: Text fehlt.`);
  if (s.length > max) bad(`${what}: höchstens ${max} Zeichen.`);
  return s;
};
const int = (x: unknown, min: number, max: number, what: string): number => {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < min || x > max) bad(`${what}: ganze Zahl von ${min} bis ${max}.`);
  return x as number;
};
const nowMs = (): number => ((globalThis as { __fnNow?: () => number }).__fnNow ?? Date.now)();
const todayIso = (): string => berlinDate(nowMs());
/** Zeile ohne user_id für das Rückgängig-Protokoll. */
const snap = (row: Row): Row => {
  const { user_id: _u, ...rest } = row;
  return rest;
};

/** Antwort der Datenbank prüfen und die Daten liefern. */
async function ok<T = Row[]>(p: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error('Datenbankfehler: ' + error.message);
  return (data ?? ([] as unknown)) as T;
}

/** Eine Zeile (maybeSingle) oder null. */
async function one(p: PromiseLike<{ data: Row | null; error: { message: string } | null }>): Promise<Row | null> {
  const { data, error } = await p;
  if (error) throw new Error('Datenbankfehler: ' + error.message);
  return data ?? null;
}

interface Ctx {
  db: Db;
  userId: string;
  today: string;
  /** Fächer des eingestellten Modus (Schule oder Studium), nur sie darf Claude benutzen */
  subjects: Row[];
  mode: 'school' | 'uni';
  plan: { freeDaysPerWeek: number; dailyLimitMin: number };
  /** Beta Block-Zeiten (plan_settings.claude_times): Uhrzeiten, Block starten und beenden, Tagesbilanz */
  betaTimes: boolean;
  profile: Row | null;
}

async function loadCtx(db: Db, userId: string): Promise<Ctx> {
  const [profile, subjects, plan] = await Promise.all([
    one(db.from('profiles').select('*').eq('user_id', userId).maybeSingle()),
    ok<Row[]>(db.from('subjects').select('*').eq('user_id', userId)),
    one(db.from('plan_settings').select('*').eq('user_id', userId).maybeSingle()),
  ]);
  const mode = profile?.role === 'student_university' ? 'uni' : 'school';
  return {
    db,
    userId,
    today: todayIso(),
    mode,
    profile,
    betaTimes: plan?.claude_times === true,
    subjects: subjects.filter((s) => (s.scope === 'uni' ? 'uni' : 'school') === mode),
    plan: {
      freeDaysPerWeek: Number(plan?.free_days_per_week ?? CONFIG.plan.defaultFreeDaysPerWeek),
      dailyLimitMin: Number(plan?.daily_limit_min ?? CONFIG.plan.defaultDailyLimitMin),
    },
  };
}

const subjectOf = (ctx: Ctx, id: unknown, what: string): Row => ctx.subjects.find((s) => s.id === id) ?? bad(`${what}: Fach „${String(id)}“ nicht gefunden (get_subjects zeigt die Ids).`);
const HOLIDAY_NAMES: Record<string, string> = { herbst: 'Herbstferien', weihnachten: 'Weihnachtsferien', ostern: 'Osterferien', sommer: 'Sommerferien' };

/** Schulferien des Bundeslands aus dem Profil (nur in der Schule, bisher nur Hessen). */
function holidaysOf(ctx: Ctx): { name: string; from: string; to: string }[] {
  const states: Record<string, readonly { kind: string; from: string; to: string }[]> = CONFIG.holidays.states;
  const list = ctx.mode === 'school' ? states[ctx.profile?.federal_state ?? ''] ?? [] : [];
  return list.map((h) => ({ name: HOLIDAY_NAMES[h.kind] ?? h.kind, from: h.from, to: h.to }));
}
const holidayName = (ctx: Ctx, iso: string): string | undefined => holidaysOf(ctx).find((h) => h.from <= iso && iso <= h.to)?.name;

/**
 * Feste Termine aus der Daily App (daily.trips): nur Name und Zeiten, die Adressen sind für die Function gesperrt.
 * Fehlt die Daily App, gibt es keine. Schul-Termine fallen wöchentlich in den Ferien aus.
 */
async function loadRoutines(ctx: Ctx): Promise<(iso: string) => { title: string; from: string; to?: string }[]> {
  let rows: Row[] = [];
  try {
    const { data, error } = await ctx.db.schema('daily').from('trips').select('title, arrive_at, end_at, weekdays, trip_date, school_only, starts_on, ends_on, skip_dates').eq('user_id', ctx.userId);
    if (!error) rows = data ?? [];
  } catch {
    /* keine Daily App */
  }
  return (iso) => {
    const wd = ((new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7) + 1;
    const free = holidayName(ctx, iso) !== undefined;
    return rows
      .filter((r) => {
        if (r.trip_date) return r.trip_date === iso;
        if ((r.starts_on && iso < String(r.starts_on)) || (r.ends_on && iso > String(r.ends_on)) || arr(r.skip_dates).includes(iso)) return false;
        return arr(r.weekdays).includes(wd) && !(r.school_only && free);
      })
      .map((r) => ({ title: String(r.title), from: String(r.arrive_at).slice(0, 5), to: clock(r.end_at) }))
      .sort((a, b) => a.from.localeCompare(b.from));
  };
}

const freeWeekdays = (n: number): string[] => (CONFIG.schedule.freeWeekdays[n] ?? []).map((d) => WEEKDAYS[d]);

/** Der Vorschlag der App gilt als veraltet, sobald sich etwas ändert, woraus er entsteht. */
async function touchSuggestion(ctx: Ctx): Promise<void> {
  await ctx.db.from('claude_suggestions').upsert({ user_id: ctx.userId, changed_at: new Date(nowMs()).toISOString() }, { onConflict: 'user_id' });
}

/** Eintrag im Protokoll (mit Rückgängig-Daten), alte Einträge werden aufgeräumt. */
async function logChange(ctx: Ctx, tool: string, summary: string, undo: Row[]): Promise<string | null> {
  const row = { user_id: ctx.userId, tool, summary: summary.slice(0, 600), undo: undo.length ? undo : null };
  const { error } = await ctx.db.from('claude_changes').insert(row);
  const cutoff = new Date(nowMs() - C.keepChangeDays * DAY_MS).toISOString();
  await ctx.db.from('claude_changes').delete().eq('user_id', ctx.userId).lt('created_at', cutoff);
  return error ? 'Das Protokoll konnte nicht geschrieben werden, die Änderung steht trotzdem in der App (nicht rückgängig zu machen).' : null;
}

/* ---------- Lesen ---------- */

const clock = (v: unknown): string | undefined => (typeof v === 'string' && /^\d{2}:\d{2}/.test(v) ? v.slice(0, 5) : undefined);
const isFinished = (b: Row): boolean => Boolean(b.finished_at) && b.actual_minutes != null;

/** Beta: Uhrzeit, Status, gebrauchte Zeit und Differenz (Plan minus Ist) eines Blocks. */
const timeOut = (b: Row) => ({
  startTime: clock(b.start_time),
  status: isFinished(b) ? 'fertig' : b.started_at ? 'läuft' : 'offen',
  startedAt: b.started_at ?? undefined,
  actualMinutes: isFinished(b) ? b.actual_minutes : undefined,
  deltaMin: isFinished(b) ? b.minutes - b.actual_minutes : undefined,
});

/** Beta: Tagesbilanz aus den fertigen Blöcken (Plan minus Ist, plus = schneller, minus = länger gebraucht). */
function balanceOut(blocks: Row[]) {
  const done = blocks.filter(isFinished);
  return {
    balanceMin: done.reduce((sum, b) => sum + b.minutes - b.actual_minutes, 0),
    done: done.length,
    running: blocks.filter((b) => !isFinished(b) && b.started_at).length,
    open: blocks.filter((b) => !b.started_at).length,
  };
}

const planBlockOut = (b: Row, subjects: Row[], beta = false) => ({
  id: b.id,
  date: b.date,
  weekday: weekday(b.date),
  subjectId: b.subject_id,
  subject: subjects.find((s) => s.id === b.subject_id)?.name ?? '?',
  examId: b.exam_id ?? null,
  minutes: b.minutes,
  note: b.note || undefined,
  ...(beta ? timeOut(b) : {}),
});

/** Gelernte Minuten je Berliner Tag (und Fach) aus den Fokus-Sitzungen. */
function learnedByDay(sessions: Row[]): Record<string, { total: number; bySubject: Record<string, number> }> {
  const out: Record<string, { total: number; bySubject: Record<string, number> }> = {};
  for (const s of sessions) {
    const d = berlinDate(Date.parse(s.ended_at));
    const e = (out[d] ??= { total: 0, bySubject: {} });
    e.total += Number(s.minutes) || 0;
    const key = s.subject_id ?? '';
    e.bySubject[key] = (e.bySubject[key] ?? 0) + (Number(s.minutes) || 0);
  }
  return out;
}

async function sessionsSince(ctx: Ctx, days: number): Promise<Row[]> {
  const since = new Date(Date.parse(ctx.today + 'T00:00:00Z') - (days + 1) * DAY_MS).toISOString();
  return await ok<Row[]>(ctx.db.from('focus_sessions').select('subject_id, ended_at, minutes').eq('user_id', ctx.userId).gte('ended_at', since));
}

async function overview(_a: Row, ctx: Ctx) {
  const { db, userId, today } = ctx;
  const [exams, topics, tasks, plan, checkins, sessions, suggestion, changes, overrides] = await Promise.all([
    ok<Row[]>(db.from('exams').select('*').eq('user_id', userId).gte('date', today).order('date')),
    ok<Row[]>(db.from('exam_topics').select('exam_id, done').eq('user_id', userId)),
    ok<Row[]>(db.from('tasks').select('id, date, done').eq('user_id', userId)),
    ok<Row[]>(db.from('claude_plan_blocks').select('*').eq('user_id', userId).gte('date', today).lte('date', addDays(today, 13)).order('date')),
    ok<Row[]>(db.from('daily_checkins').select('date, energy, sleep_hours').eq('user_id', userId).gte('date', addDays(today, -6)).order('date')),
    sessionsSince(ctx, 13),
    one(db.from('claude_suggestions').select('data, changed_at').eq('user_id', userId).maybeSingle()),
    ok<Row[]>(db.from('claude_changes').select('created_at, tool, summary, undone_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(5)),
    ok<Row[]>(db.from('day_overrides').select('date, capacity_min').eq('user_id', userId).gte('date', today).order('date')),
  ]);
  const subjectIds = new Set(ctx.subjects.map((s) => s.id));
  const learned = learnedByDay(sessions);
  const sessionsLast14 = Object.entries(learned)
    .filter(([d]) => d >= addDays(today, -13) && d <= today)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, weekday: weekday(date), minutes: v.total }));
  const myExams = exams.filter((e) => subjectIds.has(e.subject_id));
  const learnedBySubject: Record<string, number> = {};
  for (const v of Object.values(learned)) for (const [id, m] of Object.entries(v.bySubject)) learnedBySubject[id] = (learnedBySubject[id] ?? 0) + m;
  const planDays: Record<string, number> = {};
  for (const b of plan) if (subjectIds.has(b.subject_id)) planDays[b.date] = (planDays[b.date] ?? 0) + b.minutes;
  const sData = suggestion && typeof suggestion.data === 'object' ? suggestion.data : null;
  const sAt = typeof sData?.computedAt === 'string' ? sData.computedAt : null;
  const sStale = !sAt || nowMs() - Date.parse(sAt) > C.suggestionStaleHours * 3_600_000 || sData?.today !== today || (suggestion?.changed_at && Date.parse(suggestion.changed_at) > Date.parse(sAt));
  return {
    today,
    weekday: weekday(today),
    mode: ctx.mode === 'uni' ? 'Studium' : 'Schule',
    ...(ctx.mode === 'school'
      ? { holidays: { current: holidaysOf(ctx).find((h) => h.from <= today && today <= h.to) ?? null, upcoming: holidaysOf(ctx).filter((h) => h.from > today).slice(0, CONFIG.holidays.listed), note: 'Schulferien, from und to sind der erste und letzte Ferientag. In den Ferien ist kein Unterricht.' } }
      : {}),
    profile: ctx.profile ? { name: ctx.profile.name, stage: ctx.profile.stage, federalState: ctx.profile.federal_state } : null,
    planFrame: { dailyLimitMin: ctx.plan.dailyLimitMin, freeDaysPerWeek: ctx.plan.freeDaysPerWeek, freeWeekdays: freeWeekdays(ctx.plan.freeDaysPerWeek), note: 'Rahmen nur für den App-Vorschlag. Claudes eigener Plan hat feste Blöcke je Tag.' },
    subjects: ctx.subjects.map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      status: s.status,
      advanced: s.is_advanced,
      examSubject: s.is_exam_subject,
      points: s.points ?? null,
      difficulty: s.difficulty,
      learnedLast14DaysMin: learnedBySubject[s.id] ?? 0,
    })),
    upcomingExams: myExams.slice(0, 20).map((e) => ({
      id: e.id,
      title: e.title,
      subject: ctx.subjects.find((s) => s.id === e.subject_id)?.name,
      subjectId: e.subject_id,
      date: e.date,
      weekday: weekday(e.date),
      daysLeft: dayDiff(today, e.date),
      topics: { done: topics.filter((t) => t.exam_id === e.id && t.done).length, total: topics.filter((t) => t.exam_id === e.id).length },
    })),
    learnedLast14Days: sessionsLast14,
    learnedToday: learned[today]?.total ?? 0,
    tasks: { openToday: tasks.filter((t) => !t.done && t.date <= today).length, openLater: tasks.filter((t) => !t.done && t.date > today).length },
    claudePlanNext14Days: Object.entries(planDays)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, minutes]) => ({ date, weekday: weekday(date), plannedMin: minutes })),
    blockTimes: ctx.betaTimes
      ? {
          enabled: true,
          nowBerlin: new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }).format(new Date(nowMs())),
          today: { blocks: plan.filter((b) => b.date === today && subjectIds.has(b.subject_id)).map((b) => planBlockOut(b, ctx.subjects, true)), balance: balanceOut(plan.filter((b) => b.date === today && subjectIds.has(b.subject_id))) },
          note: 'Beta Block-Zeiten ist an: Blöcke mit start_block und finish_block messen, die Bilanz (Plan minus Ist) steht je Tag in balance.',
        }
      : { enabled: false, note: 'Beta Block-Zeiten ist aus (Eric schaltet sie unter Einstellungen → Claude ein). Dann gibt es keine Uhrzeiten und kein Starten und Beenden von Blöcken.' },
    dayCapacityOverrides: overrides.map((o) => ({ date: o.date, minutes: o.capacity_min })),
    checkinsLast7Days: checkins.map((c) => ({ date: c.date, energy: c.energy, sleepHours: c.sleep_hours })),
    appSuggestion: { available: Boolean(sAt), computedAt: sAt, stale: Boolean(sStale), note: 'Erst nach deinem eigenen Plan mit get_app_suggestion lesen.' },
    lastChanges: changes.map((c) => ({ at: c.created_at, tool: c.tool, summary: c.summary, undone: Boolean(c.undone_at) })),
    notes: 'Daten stammen aus dem Stand der App. Schreib-Werkzeuge ändern sofort (kein Vormerken), Eric sieht es live und kann es unter Einstellungen → Claude zurücknehmen.',
  };
}

function getSubjects(_a: Row, ctx: Ctx) {
  return {
    mode: ctx.mode === 'uni' ? 'Studium' : 'Schule',
    subjects: ctx.subjects.map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      status: s.status,
      advanced: s.is_advanced,
      examSubject: s.is_exam_subject,
      points: s.points ?? null,
      difficulty: s.difficulty,
      ...(ctx.mode === 'uni' ? { ects: s.ects ?? null, semester: s.semester ?? null, required: s.required ?? true, lecturer: s.lecturer || undefined } : {}),
    })),
  };
}

async function getExams(a: Row, ctx: Ctx) {
  const includePast = a.includePast === true;
  const [exams, topics] = await Promise.all([
    ok<Row[]>(ctx.db.from('exams').select('*').eq('user_id', ctx.userId).order('date')),
    ok<Row[]>(ctx.db.from('exam_topics').select('*').eq('user_id', ctx.userId).order('created_at')),
  ]);
  const ids = new Set(ctx.subjects.map((s) => s.id));
  return {
    exams: exams
      .filter((e) => ids.has(e.subject_id) && (includePast || e.date >= ctx.today))
      .map((e) => ({
        id: e.id,
        title: e.title,
        subject: ctx.subjects.find((s) => s.id === e.subject_id)?.name,
        subjectId: e.subject_id,
        date: e.date,
        weekday: weekday(e.date),
        daysLeft: dayDiff(ctx.today, e.date),
        ...(e.kind ? { kind: e.kind, attempt: e.attempt, registerBy: e.register_by ?? undefined, withdrawBy: e.withdraw_by ?? undefined } : {}),
        manual: { priority: e.priority_manual ?? null, totalHours: e.total_hours_manual ?? null, startDaysBefore: e.start_days_manual ?? null },
        fromLanis: Boolean(e.external_id),
        dateIsOwn: Boolean(e.external_id && e.lanis_date && e.lanis_date !== e.date),
        topics: topics.filter((t) => t.exam_id === e.id).map((t) => ({ id: t.id, title: t.title, done: t.done })),
      })),
  };
}

async function getTasks(a: Row, ctx: Ctx) {
  const from = a.from == null ? addDays(ctx.today, -C.pastTaskDays / 4) : isDate(a.from) ? a.from : bad('from: YYYY-MM-DD.');
  const to = a.to == null ? addDays(ctx.today, 60) : isDate(a.to) ? a.to : bad('to: YYYY-MM-DD.');
  const tasks = await ok<Row[]>(ctx.db.from('tasks').select('*').eq('user_id', ctx.userId).gte('date', from).lte('date', to).order('date'));
  const ids = new Set(ctx.subjects.map((s) => s.id));
  return {
    tasks: tasks
      .filter((t) => (t.subject_id === null || ids.has(t.subject_id)) && (a.includeDone === true || !t.done))
      .slice(0, 200)
      .map((t) => ({
        id: t.id,
        title: t.title,
        date: t.date,
        weekday: weekday(t.date),
        done: t.done,
        subjectId: t.subject_id,
        subject: ctx.subjects.find((s) => s.id === t.subject_id)?.name,
        minutes: t.minutes ?? undefined,
        source: t.external_id ? (String(t.external_id).startsWith('own:') ? 'eigene Hausaufgabe' : 'Lanis') : undefined,
      })),
  };
}

async function getSessions(a: Row, ctx: Ctx) {
  const days = a.days == null ? 14 : int(a.days, 1, C.readLimit.sessionsDays, 'days');
  const learned = learnedByDay(await sessionsSince(ctx, days));
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = addDays(ctx.today, -i);
    const v = learned[date];
    out.push({
      date,
      weekday: weekday(date),
      minutes: v?.total ?? 0,
      bySubject: Object.entries(v?.bySubject ?? {}).map(([id, minutes]) => ({ subject: ctx.subjects.find((s) => s.id === id)?.name ?? '(ohne Fach)', minutes })),
    });
  }
  return { days: out, note: 'Gelernte Fokus-Minuten je Tag. Karteikarten-Runden zählen mit.' };
}

async function getPlan(a: Row, ctx: Ctx) {
  const from = a.from == null ? ctx.today : isDate(a.from) ? a.from : bad('from: YYYY-MM-DD.');
  const to = a.to == null ? addDays(from, 13) : isDate(a.to) ? a.to : bad('to: YYYY-MM-DD.');
  if (to < from || dayDiff(from, to) > 90) bad('Zeitraum: to nicht vor from, höchstens 91 Tage.');
  const [blocks, overrides, sessions] = await Promise.all([
    ok<Row[]>(ctx.db.from('claude_plan_blocks').select('*').eq('user_id', ctx.userId).gte('date', from).lte('date', to).order('date')),
    ok<Row[]>(ctx.db.from('day_overrides').select('date, capacity_min').eq('user_id', ctx.userId).gte('date', from).lte('date', to)),
    sessionsSince(ctx, Math.max(0, Math.min(C.readLimit.sessionsDays, dayDiff(from, ctx.today)))),
  ]);
  const ids = new Set(ctx.subjects.map((s) => s.id));
  const routinesOf = await loadRoutines(ctx);
  const learned = learnedByDay(sessions);
  const mine = blocks.filter((b) => ids.has(b.subject_id));
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const todays = mine.filter((b) => b.date === d);
    days.push({
      date: d,
      weekday: weekday(d),
      holiday: holidayName(ctx, d),
      routines: routinesOf(d),
      plannedMin: todays.reduce((s, b) => s + b.minutes, 0),
      learnedMin: learned[d]?.total ?? 0,
      blocks: todays.map((b) => planBlockOut(b, ctx.subjects, ctx.betaTimes)),
      ...(ctx.betaTimes ? { balance: balanceOut(todays) } : {}),
      capacityOverrideMin: overrides.find((o) => o.date === d)?.capacity_min,
    });
  }
  return { from, to, days, frame: { dailyLimitMin: ctx.plan.dailyLimitMin, freeDaysPerWeek: ctx.plan.freeDaysPerWeek, freeWeekdays: freeWeekdays(ctx.plan.freeDaysPerWeek) } };
}

async function getSchedule(a: Row, ctx: Ctx) {
  const from = a.from == null ? ctx.today : isDate(a.from) ? a.from : bad('from: YYYY-MM-DD.');
  const to = a.to == null ? addDays(from, 6) : isDate(a.to) ? a.to : bad('to: YYYY-MM-DD.');
  if (to < from || dayDiff(from, to) > 20) bad('Zeitraum: to nicht vor from, höchstens 21 Tage.');
  const routinesOf = await loadRoutines(ctx);
  if (ctx.mode === 'uni') {
    const events = await ok<Row[]>(ctx.db.from('events').select('*').eq('user_id', ctx.userId));
    return {
      mode: 'Studium',
      routines: Array.from({ length: dayDiff(from, to) + 1 }, (_, i) => addDays(from, i)).map((d) => ({ date: d, routines: routinesOf(d) })).filter((d) => d.routines.length),
      note: 'Termine des Stundenplans. weekday 0 = Montag bis 6 = Sonntag (wiederkehrend), every 2 = alle 2 Wochen, Zeiten in Minuten seit Mitternacht. kind blocked = gesperrte Zeit (Job, Pendeln).',
      events: events.slice(0, 150).map((e) => ({
        title: e.title,
        kind: e.kind,
        weekday: e.weekday,
        date: e.date ?? undefined,
        startMin: e.start_min,
        endMin: e.end_min,
        every: e.every,
        validFrom: e.valid_from ?? undefined,
        validTo: e.valid_to ?? undefined,
        subject: ctx.subjects.find((s) => s.id === e.subject_id)?.name,
      })),
    };
  }
  const ttRow = await one(ctx.db.from('lanis_snapshots').select('data, fetched_at').eq('user_id', ctx.userId).eq('kind', 'timetable').maybeSingle());
  const tt = ttRow ? obj(ttRow.data) : null;
  if (!tt || !Array.isArray(tt.lessons)) return { mode: 'Schule', days: [], note: 'Kein Stundenplan in der App (Lanis-Import fehlt).' };
  const periods = arr(tt.periods) as Row[];
  const lessons = tt.lessons as Row[];
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const wd = (new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7; // 0 = Montag
    const holiday = holidayName(ctx, d);
    const day = holiday || wd > 4 || (typeof tt.validFrom === 'string' && d < tt.validFrom) ? [] : lessons.filter((l) => l.weekday === wd).sort((x, y) => x.period - y.period);
    const taken = new Set<number>();
    for (const l of day) for (let p = l.period; p < l.period + (l.span || 1); p++) taken.add(p);
    const first = day.length ? Math.min(...day.map((l) => l.period)) : 0;
    const last = day.length ? Math.max(...day.map((l) => l.period + (l.span || 1) - 1)) : 0;
    const free = periods.filter((p) => day.length && p.period > first && p.period < last && !taken.has(p.period));
    days.push({
      date: d,
      weekday: weekday(d),
      holiday,
      routines: routinesOf(d),
      schoolUntil: day.length ? day.reduce((m, l) => (l.end > m ? l.end : m), '') : null,
      lessons: day.map((l) => ({ period: l.period, start: l.start, end: l.end, subject: l.abbr, room: l.room || undefined })),
      freePeriods: free.map((p) => ({ period: p.period, start: p.start, end: p.end, lunch: p.period > CONFIG.school.lunchAfterPeriod && p.period < CONFIG.school.lunchBeforePeriod ? true : undefined })),
    });
  }
  return { mode: 'Schule', days, note: 'Regulärer Stundenplan aus Lanis (Vertretungen sind nicht enthalten). Freistunden in der Mittagspause (lunch) zählen nicht als Lernzeit. Tage mit holiday sind Ferien ohne Unterricht.' };
}

async function getNotes(a: Row, ctx: Ctx) {
  const limit = a.limit == null ? 6 : int(a.limit, 1, C.readLimit.notes, 'limit');
  let q = ctx.db.from('lesson_notes').select('id, subject_id, lesson_date, title, summary').eq('user_id', ctx.userId);
  if (a.subjectId != null) q = q.eq('subject_id', subjectOf(ctx, a.subjectId, 'subjectId').id);
  const notes = await ok<Row[]>(q.order('lesson_date', { ascending: false }).limit(limit * 3));
  const ids = new Set(ctx.subjects.map((s) => s.id));
  return {
    notes: notes
      .filter((n) => n.subject_id === null || ids.has(n.subject_id))
      .slice(0, limit)
      .map((n) => ({
        id: n.id,
        date: n.lesson_date,
        subject: ctx.subjects.find((s) => s.id === n.subject_id)?.name,
        title: n.title,
        topic: n.summary?.thema,
        keyPoints: Array.isArray(n.summary?.kernaussagen) ? n.summary.kernaussagen.slice(0, 8) : undefined,
      })),
    note: 'Zusammenfassungen der Arbeitsblätter, nur das Wichtigste.',
  };
}

async function getGrades(a: Row, ctx: Ctx) {
  let q = ctx.db.from('grades').select('*').eq('user_id', ctx.userId);
  if (a.subjectId != null) q = q.eq('subject_id', subjectOf(ctx, a.subjectId, 'subjectId').id);
  const grades = await ok<Row[]>(q.order('date', { ascending: false }).limit(C.readLimit.grades));
  const ids = new Set(ctx.subjects.map((s) => s.id));
  return {
    note: 'Notenpunkte 0 bis 15. kind exam = Klausur, sonst sonstige Leistung. Die App rechnet die Kursnote selbst.',
    grades: grades
      .filter((g) => ids.has(g.subject_id))
      .map((g) => ({ date: g.date, quarter: g.quarter, subject: ctx.subjects.find((s) => s.id === g.subject_id)?.name, kind: g.kind, title: g.title || undefined, points: g.points, weight: g.weight })),
  };
}

async function getAppSuggestion(a: Row, ctx: Ctx) {
  const mine = typeof a.myPlanSummary === 'string' ? a.myPlanSummary.trim() : '';
  if (mine.length < 30)
    bad('Der Vorschlag der App ist nachrangig. Erstelle zuerst deinen EIGENEN Plan (aus Klausuren, Lernstand, Stundenplan, Energie und Erics Wünschen) und beschreibe ihn in myPlanSummary (mindestens 30 Zeichen). Erst dann gibt es den Vorschlag der App zum Vergleichen.');
  const row = await one(ctx.db.from('claude_suggestions').select('data, changed_at').eq('user_id', ctx.userId).maybeSingle());
  const data = row && typeof row.data === 'object' ? row.data : null;
  if (!data || typeof data.computedAt !== 'string')
    return { available: false, message: 'Die App hat noch keinen Vorschlag gespeichert. Eric muss die Study App einmal öffnen (dann rechnet sie ihn und schreibt ihn hierher).' };
  const stale = nowMs() - Date.parse(data.computedAt) > C.suggestionStaleHours * 3_600_000 || data.today !== ctx.today || (row?.changed_at && Date.parse(row.changed_at) > Date.parse(data.computedAt));
  return {
    available: true,
    stale: Boolean(stale),
    staleNote: stale ? 'Der Vorschlag ist nicht mehr aktuell (Daten haben sich seit der Berechnung geändert oder sie ist alt). Sag Eric, dass er die App öffnen soll, um ihn zu erneuern, und gewichte ihn niedriger.' : undefined,
    howToUse: 'Lege diesen Vorschlag neben deinen eigenen Plan, nenne Eric die Unterschiede und hinterfrage ihn kritisch (Gesamtzeit, Gleichverteilung, ignoriert Alltag und Energie). Eric entscheidet. Wenn er weniger Zeit braucht, gilt das.',
    yourPlanWas: mine,
    suggestion: data,
  };
}

async function listChanges(a: Row, ctx: Ctx) {
  const limit = a.limit == null ? 10 : int(a.limit, 1, 30, 'limit');
  const rows = await ok<Row[]>(ctx.db.from('claude_changes').select('created_at, tool, summary, undone_at').eq('user_id', ctx.userId).order('created_at', { ascending: false }).limit(limit));
  return { changes: rows.map((c) => ({ at: c.created_at, tool: c.tool, summary: c.summary, undone: Boolean(c.undone_at) })), note: 'Eric kann jede Änderung unter Einstellungen → Claude zurücknehmen (14 Tage).' };
}

/* ---------- Schreiben ---------- */

function checkDate(d: unknown, ctx: Ctx, what: string, opts: { past?: number; future?: number } = {}): string {
  if (!isDate(d)) bad(`${what}: Datum im Format YYYY-MM-DD.`);
  const s = d as string;
  const min = addDays(ctx.today, -(opts.past ?? 0));
  const max = addDays(ctx.today, opts.future ?? C.horizonDays);
  if (s < min) bad(`${what}: ${s} liegt zu weit zurück (frühestens ${min}).`);
  if (s > max) bad(`${what}: ${s} liegt zu weit voraus (spätestens ${max}).`);
  return s;
}

async function setPlanDays(a: Row, ctx: Ctx) {
  const days = arr(a.days);
  if (days.length === 0) bad('days: mindestens ein Tag.');
  if (days.length > C.maxDaysPerCall) bad(`days: höchstens ${C.maxDaysPerCall} Tage pro Auftrag.`);
  const seen = new Set<string>();
  const rows: Row[] = [];
  const warnings: string[] = [];
  const exams = await ok<Row[]>(ctx.db.from('exams').select('id, subject_id, date, title').eq('user_id', ctx.userId));
  // Gestartete oder fertige Blöcke (Beta Block-Zeiten) bleiben, ein Tag wird nur in seinen übrigen Blöcken ersetzt
  const askedDates = arr(days).map((d) => obj(d).date).filter((d): d is string => isDate(d));
  const lockedAll = askedDates.length ? (await ok<Row[]>(ctx.db.from('claude_plan_blocks').select('*').eq('user_id', ctx.userId).in('date', askedDates))).filter((b) => b.started_at) : [];
  const perDay: { date: string; minutes: number }[] = [];
  const timed: { date: string; start?: string; minutes: number; what: string }[] = [];
  for (const raw of days) {
    const d = obj(raw);
    const date = checkDate(d.date, ctx, 'days[].date');
    if (seen.has(date)) bad(`Der Tag ${date} steht doppelt in days.`);
    seen.add(date);
    const blocks = arr(d.blocks);
    if (blocks.length > C.maxBlocksPerDay) bad(`${date}: höchstens ${C.maxBlocksPerDay} Blöcke pro Tag.`);
    let sum = 0;
    for (const braw of blocks) {
      const b = obj(braw);
      const subject = subjectOf(ctx, b.subjectId, `${date} subjectId`);
      const minutes = int(b.minutes, C.minutes.min, C.minutes.max, `${date} minutes`);
      if (minutes % C.minutes.step !== 0) bad(`${date} minutes: ein Vielfaches von ${C.minutes.step}.`);
      let examId: string | null = null;
      if (b.examId != null && b.examId !== '') {
        const ex = exams.find((e) => e.id === b.examId);
        if (!ex || ex.subject_id !== subject.id) bad(`${date}: Klausur „${String(b.examId)}“ nicht gefunden oder nicht von ${subject.name} (get_exams zeigt die Ids).`);
        examId = ex!.id;
        if (date > ex!.date) warnings.push(`${date}: ${subject.name}-Block nach dem Klausurtermin (${ex!.date}).`);
      }
      const note = b.note == null || b.note === '' ? '' : str(b.note, C.noteMax, `${date} note`);
      let startTime: string | undefined;
      if (b.start != null && b.start !== '') {
        if (!ctx.betaTimes) bad(`${date}: Uhrzeiten gehören zur Beta „Block-Zeiten“, die ausgeschaltet ist (Eric schaltet sie unter Einstellungen → Claude ein). Lass start weg.`);
        if (typeof b.start !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.start)) bad(`${date} start: Uhrzeit im Format HH:MM (z. B. 16:00).`);
        startTime = b.start as string;
      }
      sum += minutes;
      rows.push({ id: crypto.randomUUID(), user_id: ctx.userId, date, subject_id: subject.id, exam_id: examId, minutes, note, ...(startTime ? { start_time: startTime } : {}) });
      timed.push({ date, start: startTime, minutes, what: subject.name });
    }
    for (const l of lockedAll.filter((x) => x.date === date)) {
      sum += l.minutes;
      timed.push({ date, start: clock(l.start_time), minutes: l.minutes, what: ctx.subjects.find((s) => s.id === l.subject_id)?.name ?? '?' });
    }
    if (sum > MAX_DAY_MIN) bad(`${date}: ${sum} Minuten an einem Tag sind zu viel (höchstens ${MAX_DAY_MIN}).`);
    if (sum > ctx.plan.dailyLimitMin) warnings.push(`${date} (${weekday(date)}): ${sum} min liegen über dem Tageslimit der App (${ctx.plan.dailyLimitMin} min).`);
    if (sum > 0 && freeWeekdays(ctx.plan.freeDaysPerWeek).includes(weekday(date))) warnings.push(`${date} (${weekday(date)}) ist laut App-Einstellung lernfrei.`);
    perDay.push({ date, minutes: sum });
  }
  const dates = [...seen];
  const lockedIds = new Set(lockedAll.map((l) => l.id));
  const existing = (await ok<Row[]>(ctx.db.from('claude_plan_blocks').select('*').eq('user_id', ctx.userId).in('date', dates))).filter((e) => !lockedIds.has(e.id));
  const total = await ok<Row[]>(ctx.db.from('claude_plan_blocks').select('id').eq('user_id', ctx.userId));
  if (total.length - existing.length + rows.length > C.maxBlocksTotal) bad(`Zu viele Blöcke im Plan (höchstens ${C.maxBlocksTotal}). Lösche alte Tage mit clear_plan.`);
  if (existing.length) await ok(ctx.db.from('claude_plan_blocks').delete().eq('user_id', ctx.userId).in('id', existing.map((e) => e.id)));
  if (rows.length) {
    const { error } = await ctx.db.from('claude_plan_blocks').insert(rows);
    if (error) {
      if (existing.length) await ctx.db.from('claude_plan_blocks').insert(existing); // alten Stand zurückholen
      throw new Error('Datenbankfehler: ' + error.message);
    }
  }
  if (lockedAll.length) warnings.push(`${lockedAll.length} gestartete oder fertige ${lockedAll.length === 1 ? 'Block blieb' : 'Blöcke blieben'} unverändert (zählen zur Tagessumme). Sende bei solchen Tagen nur die übrigen Blöcke.`);
  for (const d of dates) {
    const slots = timed.filter((t) => t.date === d && t.start).map((t) => ({ ...t, from: Number(t.start!.slice(0, 2)) * 60 + Number(t.start!.slice(3)) })).sort((a, b) => a.from - b.from);
    for (let i = 1; i < slots.length; i++) if (slots[i].from < slots[i - 1].from + slots[i - 1].minutes) warnings.push(`${d}: ${slots[i - 1].what} (${slots[i - 1].start}, ${slots[i - 1].minutes} min) und ${slots[i].what} (${slots[i].start}) überschneiden sich.`);
  }
  const sorted = [...dates].sort();
  const minutesTotal = perDay.reduce((s, d) => s + d.minutes, 0);
  const undo: Row[] = [{ table: 'claude_plan_blocks', ...(rows.length ? { delete: rows.map((r) => ({ id: r.id })) } : {}), ...(existing.length ? { upsert: existing.map(snap) } : {}) }].filter((o) => o.delete || o.upsert);
  const logWarning = await logChange(ctx, 'set_plan_days', `Lernplan gesetzt: ${dates.length} ${dates.length === 1 ? 'Tag' : 'Tage'} (${sorted[0]}${sorted.length > 1 ? ' bis ' + sorted[sorted.length - 1] : ''}), ${minutesTotal} min in ${rows.length} Blöcken`, undo);
  return {
    saved: true,
    days: perDay.sort((x, y) => x.date.localeCompare(y.date)).map((d) => ({ date: d.date, weekday: weekday(d.date), plannedMin: d.minutes })),
    blocks: rows.length,
    blockIds: ctx.betaTimes ? rows.map((r) => ({ id: r.id, date: r.date, subject: ctx.subjects.find((s) => s.id === r.subject_id)?.name, minutes: r.minutes, startTime: r.start_time })) : undefined,
    replacedBlocks: existing.length,
    warnings: [...warnings, ...(logWarning ? [logWarning] : [])],
    note: 'Eingetragen. Eric sieht es sofort im Plan und kann es unter Einstellungen → Claude zurücknehmen.',
  };
}

/* ---------- Beta Block-Zeiten: Block starten, beenden, zurücksetzen ---------- */

function needBeta(ctx: Ctx): void {
  if (!ctx.betaTimes) bad('Die Beta „Block-Zeiten“ ist ausgeschaltet. Eric schaltet sie in der Study App unter Einstellungen → Claude ein. Bis dahin gibt es kein Starten und Beenden von Blöcken.');
}

async function blockOf(ctx: Ctx, id: unknown): Promise<Row> {
  const blockId = str(id, 80, 'blockId');
  const b = await one(ctx.db.from('claude_plan_blocks').select('*').eq('user_id', ctx.userId).eq('id', blockId).maybeSingle());
  if (!b || !ctx.subjects.some((s) => s.id === b.subject_id)) bad(`Block „${blockId}“ nicht gefunden (get_plan zeigt die Ids der Blöcke).`);
  return b!;
}

const blockLabel = (b: Row, ctx: Ctx): string => `${ctx.subjects.find((s) => s.id === b.subject_id)?.name ?? '?'} ${b.minutes} min am ${b.date}`;

async function startBlock(a: Row, ctx: Ctx) {
  needBeta(ctx);
  const b = await blockOf(ctx, a.blockId);
  if (b.date !== ctx.today) bad(`Nur Blöcke von heute lassen sich starten (dieser ist vom ${b.date}). Verschiebe ihn vorher mit set_plan_days.`);
  if (isFinished(b)) bad('Dieser Block ist schon fertig. Mit reset_block lässt er sich zurücksetzen und neu starten.');
  if (b.started_at) {
    return { saved: true, alreadyRunning: true, block: planBlockOut(b, ctx.subjects, true), note: 'Der Block läuft schon, die Startzeit bleibt.' };
  }
  const startedAt = new Date(nowMs()).toISOString();
  await ok(ctx.db.from('claude_plan_blocks').update({ started_at: startedAt }).eq('user_id', ctx.userId).eq('id', b.id));
  const others = (await ok<Row[]>(ctx.db.from('claude_plan_blocks').select('id, subject_id, minutes').eq('user_id', ctx.userId).eq('date', ctx.today).not('started_at', 'is', null).is('finished_at', null).neq('id', b.id))).length;
  const logWarning = await logChange(ctx, 'start_block', `Block gestartet: ${blockLabel(b, ctx)}`, [{ table: 'claude_plan_blocks', upsert: [snap(b)] }]);
  return {
    saved: true,
    block: planBlockOut({ ...b, started_at: startedAt }, ctx.subjects, true),
    startedAt,
    warnings: [...(others ? [`${others} anderer Block läuft noch. Beende ihn mit finish_block, sonst stimmt die Bilanz nicht.`] : []), ...(logWarning ? [logWarning] : [])],
    note: 'Gestartet. Der Server misst jetzt die Zeit. Rufe finish_block auf, sobald Eric fertig ist.',
  };
}

async function finishBlock(a: Row, ctx: Ctx) {
  needBeta(ctx);
  const T = C.times;
  const b = await blockOf(ctx, a.blockId);
  if (b.date < addDays(ctx.today, -1) || b.date > ctx.today) bad(`Nur Blöcke von heute oder gestern lassen sich beenden (dieser ist vom ${b.date}).`);
  if (isFinished(b)) bad('Dieser Block ist schon fertig. Mit reset_block lässt er sich zurücksetzen.');
  const pauseMin = a.pauseMin == null ? 0 : int(a.pauseMin, 0, T.maxPauseMin, 'pauseMin');
  const now = nowMs();
  let actual: number;
  let startedMs: number;
  let source: 'gemessen' | 'genannt';
  if (a.minutes != null) {
    actual = int(a.minutes, 0, T.maxActualMin, 'minutes');
    source = 'genannt';
    startedMs = b.started_at ? Date.parse(b.started_at) : now - actual * 60_000;
  } else {
    if (!b.started_at) bad('Dieser Block wurde nicht gestartet, die Zeit lässt sich nicht messen. Frage Eric, wie lange er gebraucht hat, und gib sie als minutes an.');
    startedMs = Date.parse(b.started_at);
    actual = Math.max(0, Math.round((now - startedMs) / 60_000 - pauseMin));
    source = 'gemessen';
    const limit = Math.min(T.maxActualMin, Math.max(b.minutes * T.overrunFactor, b.minutes + T.overrunSlackMin));
    if (actual > limit) {
      return {
        saved: false,
        needsMinutes: true,
        measuredMin: actual,
        message: `Gemessen wären ${actual} min bei ${b.minutes} min Plan, das ist unglaubhaft (wahrscheinlich wurde „fertig“ nicht gesagt). Frage Eric, wie lange er wirklich gebraucht hat, und rufe finish_block erneut mit minutes auf.`,
      };
    }
  }
  const finishedAt = new Date(now).toISOString();
  const startedAt = new Date(startedMs).toISOString();
  const patch = { started_at: startedAt, finished_at: finishedAt, actual_minutes: actual };
  await ok(ctx.db.from('claude_plan_blocks').update(patch).eq('user_id', ctx.userId).eq('id', b.id));

  // Die Zeit zählt auch als Lernzeit (Serie, Wochenrückblick, Realitätscheck), außer der App-Timer lief für das Fach parallel (nie doppelt zählen)
  const undo: Row[] = [{ table: 'claude_plan_blocks', upsert: [snap(b)] }];
  let countedAs: 'lernzeit' | 'timer_lief_parallel' | 'keine_zeit' = 'lernzeit';
  if (actual === 0) countedAs = 'keine_zeit';
  else {
    const overlap = await ok<Row[]>(ctx.db.from('focus_sessions').select('id').eq('user_id', ctx.userId).eq('subject_id', b.subject_id).neq('id', `cb:${b.id}`).gte('ended_at', startedAt).lte('started_at', finishedAt).limit(1));
    if (overlap.length) countedAs = 'timer_lief_parallel';
    else {
      await ok(ctx.db.from('focus_sessions').upsert({ id: `cb:${b.id}`, user_id: ctx.userId, subject_id: b.subject_id, started_at: startedAt, ended_at: finishedAt, minutes: actual }, { onConflict: 'id' }));
      undo.push({ table: 'focus_sessions', delete: [{ id: `cb:${b.id}` }] });
    }
  }
  const delta = b.minutes - actual;
  const logWarning = await logChange(ctx, 'finish_block', `Block beendet: ${blockLabel(b, ctx)}, gebraucht ${actual} min (${delta >= 0 ? '+' : '−'}${Math.abs(delta)} min)`, undo);
  const dayBlocks = (await ok<Row[]>(ctx.db.from('claude_plan_blocks').select('*').eq('user_id', ctx.userId).eq('date', b.date))).filter((x) => ctx.subjects.some((s) => s.id === x.subject_id));
  return {
    saved: true,
    block: planBlockOut({ ...b, ...patch }, ctx.subjects, true),
    plannedMin: b.minutes,
    actualMin: actual,
    minutesSource: source,
    deltaMin: delta,
    verdict: delta === 0 ? 'genau im Plan' : delta > 0 ? `${delta} min schneller als geplant (Plus)` : `${-delta} min länger als geplant (Minus)`,
    dayBalance: { date: b.date, ...balanceOut(dayBlocks) },
    countedAs,
    warnings: logWarning ? [logWarning] : [],
    note: 'Beendet. Sag Eric kurz, wie der Block lief und wie die Tagesbilanz jetzt steht (Plus oder Minus).',
  };
}

async function resetBlock(a: Row, ctx: Ctx) {
  needBeta(ctx);
  const b = await blockOf(ctx, a.blockId);
  if (!b.started_at) bad('Dieser Block wurde nie gestartet, es gibt nichts zurückzusetzen.');
  const undo: Row[] = [{ table: 'claude_plan_blocks', upsert: [snap(b)] }];
  await ok(ctx.db.from('claude_plan_blocks').update({ started_at: null, finished_at: null, actual_minutes: null }).eq('user_id', ctx.userId).eq('id', b.id));
  const sess = await ok<Row[]>(ctx.db.from('focus_sessions').select('*').eq('user_id', ctx.userId).eq('id', `cb:${b.id}`));
  if (sess.length) {
    await ok(ctx.db.from('focus_sessions').delete().eq('user_id', ctx.userId).eq('id', `cb:${b.id}`));
    undo.push({ table: 'focus_sessions', upsert: sess.map(snap) });
  }
  const logWarning = await logChange(ctx, 'reset_block', `Block zurückgesetzt: ${blockLabel(b, ctx)}`, undo);
  return { saved: true, warnings: logWarning ? [logWarning] : [], note: 'Zurückgesetzt, der Block ist wieder offen.' };
}

async function clearPlan(a: Row, ctx: Ctx) {
  const from = checkDate(a.from, ctx, 'from');
  const to = a.to == null || a.to === '' ? from : checkDate(a.to, ctx, 'to');
  if (to < from) bad('to darf nicht vor from liegen.');
  const rows = await ok<Row[]>(ctx.db.from('claude_plan_blocks').select('*').eq('user_id', ctx.userId).gte('date', from).lte('date', to));
  if (rows.length === 0) bad('In diesem Zeitraum steht nichts im Plan.');
  await ok(ctx.db.from('claude_plan_blocks').delete().eq('user_id', ctx.userId).in('id', rows.map((r) => r.id)));
  const logWarning = await logChange(ctx, 'clear_plan', `Lernplan geleert: ${from}${to !== from ? ' bis ' + to : ''} (${rows.length} Blöcke)`, [{ table: 'claude_plan_blocks', upsert: rows.map(snap) }]);
  return { cleared: rows.length, warnings: logWarning ? [logWarning] : [] };
}

async function setPlanFrame(a: Row, ctx: Ctx) {
  const wantLimit = a.dailyLimitMin !== undefined;
  const wantFree = a.freeDaysPerWeek !== undefined;
  const caps = arr(a.dayCapacities);
  if (!wantLimit && !wantFree && caps.length === 0) bad('Nichts zu ändern: dailyLimitMin, freeDaysPerWeek oder dayCapacities angeben.');
  const undo: Row[] = [];
  const parts: string[] = [];
  if (wantLimit || wantFree) {
    const limit = wantLimit ? int(a.dailyLimitMin, C.dailyLimitMin.min, C.dailyLimitMin.max, 'dailyLimitMin') : ctx.plan.dailyLimitMin;
    const free = wantFree ? int(a.freeDaysPerWeek, 0, 2, 'freeDaysPerWeek') : ctx.plan.freeDaysPerWeek;
    await ok(ctx.db.from('plan_settings').upsert({ user_id: ctx.userId, free_days_per_week: free, daily_limit_min: limit }, { onConflict: 'user_id' }));
    undo.push({ table: 'plan_settings', upsert: [{ free_days_per_week: ctx.plan.freeDaysPerWeek, daily_limit_min: ctx.plan.dailyLimitMin }] });
    if (wantLimit) parts.push(`Tageslimit ${ctx.plan.dailyLimitMin} → ${limit} min`);
    if (wantFree) parts.push(`lernfreie Tage ${ctx.plan.freeDaysPerWeek} → ${free} pro Woche`);
  }
  if (caps.length) {
    if (caps.length > C.maxDaysPerCall) bad(`dayCapacities: höchstens ${C.maxDaysPerCall} Tage.`);
    const dates = new Set<string>();
    const entries = caps.map((raw) => {
      const c = obj(raw);
      const date = checkDate(c.date, ctx, 'dayCapacities[].date');
      if (dates.has(date)) bad(`Der Tag ${date} steht doppelt in dayCapacities.`);
      dates.add(date);
      const minutes = c.minutes === null ? null : int(c.minutes, 0, 600, `${date} minutes`);
      return { date, minutes };
    });
    const old = await ok<Row[]>(ctx.db.from('day_overrides').select('date, capacity_min').eq('user_id', ctx.userId).in('date', [...dates]));
    const toSet = entries.filter((e) => e.minutes !== null);
    const toClear = entries.filter((e) => e.minutes === null && old.some((o) => o.date === e.date));
    if (toSet.length) await ok(ctx.db.from('day_overrides').upsert(toSet.map((e) => ({ user_id: ctx.userId, date: e.date, capacity_min: e.minutes })), { onConflict: 'user_id,date' }));
    if (toClear.length) await ok(ctx.db.from('day_overrides').delete().eq('user_id', ctx.userId).in('date', toClear.map((e) => e.date)));
    undo.push({
      table: 'day_overrides',
      ...(toSet.some((e) => !old.some((o) => o.date === e.date)) ? { delete: toSet.filter((e) => !old.some((o) => o.date === e.date)).map((e) => ({ date: e.date })) } : {}),
      ...(old.length ? { upsert: old.filter((o) => toSet.some((e) => e.date === o.date) || toClear.some((e) => e.date === o.date)).map((o) => ({ date: o.date, capacity_min: o.capacity_min })) } : {}),
    });
    parts.push(`${toSet.length} Tageskapazitäten gesetzt, ${toClear.length} zurückgesetzt`);
  }
  const clean = undo.filter((o) => o.delete?.length || o.upsert?.length).map((o) => ({ table: o.table, ...(o.delete?.length ? { delete: o.delete } : {}), ...(o.upsert?.length ? { upsert: o.upsert } : {}) }));
  await touchSuggestion(ctx);
  const logWarning = await logChange(ctx, 'set_plan_frame', `Planrahmen: ${parts.join(', ')}`, clean);
  return { saved: true, changes: parts, warnings: logWarning ? [logWarning] : [], note: 'Der Rahmen steuert nur den Vorschlag der App. Claudes Plan steht in den Blöcken (set_plan_days).' };
}

async function changeTasks(a: Row, ctx: Ctx) {
  const add = arr(a.add);
  const update = arr(a.update);
  const remove = arr(a.remove);
  if (add.length + update.length + remove.length === 0) bad('Nichts zu tun: add, update oder remove angeben.');
  if (add.length + update.length + remove.length > C.maxTasksPerCall) bad(`Höchstens ${C.maxTasksPerCall} Änderungen pro Auftrag.`);
  const tasks = await ok<Row[]>(ctx.db.from('tasks').select('*').eq('user_id', ctx.userId));
  const newRows: Row[] = add.map((raw) => {
    const t = obj(raw);
    const subject = t.subjectId == null || t.subjectId === '' ? null : subjectOf(ctx, t.subjectId, 'add[].subjectId');
    return {
      id: crypto.randomUUID(),
      user_id: ctx.userId,
      subject_id: subject?.id ?? null,
      title: str(t.title, 120, 'add[].title'),
      minutes: t.minutes == null ? null : int(t.minutes, 5, 600, 'add[].minutes'),
      date: checkDate(t.date, ctx, 'add[].date', { past: 14, future: 365 }),
      done: false,
    };
  });
  const changed: Row[] = [];
  const oldRows: Row[] = [];
  const bumpId = new Set<string>();
  for (const raw of update) {
    const u = obj(raw);
    const old = tasks.find((t) => t.id === u.id) ?? bad(`update: Aufgabe „${String(u.id)}“ nicht gefunden (get_tasks zeigt die Ids).`);
    if (bumpId.has(old.id)) bad(`update: Aufgabe ${old.id} steht doppelt.`);
    bumpId.add(old.id);
    const next = { ...old };
    if (u.title !== undefined) {
      if (old.external_id && !String(old.external_id).startsWith('own:')) bad('Den Titel einer Aufgabe aus Lanis ändert Claude nicht (nur Datum, Minuten, erledigt).');
      next.title = str(u.title, 120, 'update[].title');
    }
    if (u.date !== undefined) next.date = checkDate(u.date, ctx, 'update[].date', { past: C.pastTaskDays, future: 365 });
    if (u.minutes !== undefined) next.minutes = u.minutes === null ? null : int(u.minutes, 5, 600, 'update[].minutes');
    if (u.done !== undefined) {
      if (typeof u.done !== 'boolean') bad('update[].done: true oder false.');
      next.done = u.done;
    }
    if (u.subjectId !== undefined) next.subject_id = u.subjectId === null ? null : subjectOf(ctx, u.subjectId, 'update[].subjectId').id;
    oldRows.push(old);
    changed.push(next);
  }
  const removeRows = remove.map((id) => {
    const t = tasks.find((x) => x.id === id) ?? bad(`remove: Aufgabe „${String(id)}“ nicht gefunden.`);
    if (t.external_id && !String(t.external_id).startsWith('own:')) bad(`remove: „${t.title}“ kommt aus Lanis, markiere sie lieber als erledigt (update done).`);
    if (bumpId.has(t.id)) bad(`Aufgabe ${t.id} steht in update und remove.`);
    return t;
  });
  if (newRows.length) await ok(ctx.db.from('tasks').insert(newRows));
  if (changed.length) await ok(ctx.db.from('tasks').upsert(changed, { onConflict: 'id' }));
  if (removeRows.length) await ok(ctx.db.from('tasks').delete().eq('user_id', ctx.userId).in('id', removeRows.map((t) => t.id)));
  const undoOps: Row = { table: 'tasks' };
  if (newRows.length) undoOps.delete = newRows.map((r) => ({ id: r.id }));
  const restore = [...oldRows, ...removeRows].map(snap);
  if (restore.length) undoOps.upsert = restore;
  const bits = [newRows.length && `${newRows.length} angelegt`, changed.length && `${changed.length} geändert`, removeRows.length && `${removeRows.length} gelöscht`].filter(Boolean);
  const logWarning = await logChange(ctx, 'change_tasks', `Aufgaben: ${bits.join(', ')}${newRows.length ? ` (${newRows.slice(0, 3).map((r) => r.title).join('; ')}${newRows.length > 3 ? ' …' : ''})` : ''}`, [undoOps]);
  return { saved: true, added: newRows.map((r) => ({ id: r.id, title: r.title, date: r.date })), changed: changed.length, removed: removeRows.length, warnings: logWarning ? [logWarning] : [] };
}

async function changeExam(a: Row, ctx: Ctx) {
  const exam = await one(ctx.db.from('exams').select('*').eq('user_id', ctx.userId).eq('id', String(a.id ?? '')).maybeSingle());
  if (!exam || !ctx.subjects.some((s) => s.id === exam.subject_id)) bad(`Klausur „${String(a.id)}“ nicht gefunden (get_exams zeigt die Ids).`);
  const next: Row = { ...exam };
  const parts: string[] = [];
  if (a.date !== undefined) {
    const date = checkDate(a.date, ctx, 'date', { past: 0, future: 730 });
    // Eigener Termin hat Vorrang vor Lanis: das alte Datum als Lanis-Datum merken, damit die App es nicht überschreibt
    if (exam.external_id && !exam.lanis_date) next.lanis_date = exam.date;
    next.date = date;
    parts.push(`Termin ${exam.date} → ${date}`);
  }
  if (a.title !== undefined) {
    next.title = str(a.title, 120, 'title', 0);
    parts.push(`Titel „${next.title}“`);
  }
  if (a.priority !== undefined) {
    next.priority_manual = a.priority === null ? null : int(a.priority, 1, 10, 'priority');
    parts.push(`Priorität ${next.priority_manual ?? 'automatisch'}`);
  }
  if (a.totalHours !== undefined) {
    if (a.totalHours !== null && (typeof a.totalHours !== 'number' || a.totalHours < 0 || a.totalHours > 200)) bad('totalHours: Zahl von 0 bis 200 (Stunden) oder null für automatisch.');
    next.total_hours_manual = a.totalHours;
    parts.push(`Gesamtzeit ${a.totalHours === null ? 'automatisch' : a.totalHours + ' h'}`);
  }
  if (a.startDaysBefore !== undefined) {
    next.start_days_manual = a.startDaysBefore === null ? null : int(a.startDaysBefore, 1, 365, 'startDaysBefore');
    parts.push(`Vorlauf ${next.start_days_manual ?? 'automatisch'} Tage`);
  }
  if (parts.length === 0) bad('Nichts zu ändern: date, title, priority, totalHours oder startDaysBefore angeben.');
  await ok(ctx.db.from('exams').upsert(next, { onConflict: 'id' }));
  await touchSuggestion(ctx);
  const name = exam.title || ctx.subjects.find((s) => s.id === exam.subject_id)?.name;
  const logWarning = await logChange(ctx, 'change_exam', `Klausur ${name}: ${parts.join(', ')}`, [{ table: 'exams', upsert: [snap(exam)] }]);
  return { saved: true, exam: { id: exam.id, title: next.title, date: next.date }, changes: parts, warnings: logWarning ? [logWarning] : [] };
}

async function changeTopics(a: Row, ctx: Ctx) {
  const exam = await one(ctx.db.from('exams').select('id, title, subject_id').eq('user_id', ctx.userId).eq('id', String(a.examId ?? '')).maybeSingle());
  if (!exam || !ctx.subjects.some((s) => s.id === exam.subject_id)) bad(`Klausur „${String(a.examId)}“ nicht gefunden (get_exams zeigt die Ids).`);
  const add = arr(a.add);
  const remove = arr(a.remove);
  const setDone = arr(a.setDone);
  if (add.length + remove.length + setDone.length === 0) bad('Nichts zu tun: add, remove oder setDone angeben.');
  if (add.length + remove.length + setDone.length > C.maxTopicsPerCall) bad(`Höchstens ${C.maxTopicsPerCall} Änderungen pro Auftrag.`);
  const topics = await ok<Row[]>(ctx.db.from('exam_topics').select('*').eq('user_id', ctx.userId).eq('exam_id', exam.id));
  const known = new Set(topics.map((t) => t.title.trim().toLowerCase()));
  const newRows = add
    .map((t) => str(t, 120, 'add[]'))
    .filter((title) => {
      const k = title.toLowerCase();
      if (known.has(k)) return false; // schon vorhanden
      known.add(k);
      return true;
    })
    .map((title) => ({ id: crypto.randomUUID(), user_id: ctx.userId, exam_id: exam.id, title, done: false }));
  const removeRows = remove.map((id) => topics.find((t) => t.id === id) ?? bad(`remove: Thema „${String(id)}“ gehört nicht zu dieser Klausur.`));
  const doneRows = setDone.map((raw) => {
    const s = obj(raw);
    const t = topics.find((x) => x.id === s.id) ?? bad(`setDone: Thema „${String(s.id)}“ gehört nicht zu dieser Klausur.`);
    if (typeof s.done !== 'boolean') bad('setDone[].done: true oder false.');
    if (removeRows.some((r) => r.id === t.id)) bad(`Thema ${t.id} steht in remove und setDone.`);
    return { old: t, next: { ...t, done: s.done } };
  });
  if (newRows.length) await ok(ctx.db.from('exam_topics').insert(newRows));
  if (doneRows.length) await ok(ctx.db.from('exam_topics').upsert(doneRows.map((d) => d.next), { onConflict: 'id' }));
  if (removeRows.length) await ok(ctx.db.from('exam_topics').delete().eq('user_id', ctx.userId).in('id', removeRows.map((t) => t.id)));
  const undoOps: Row = { table: 'exam_topics' };
  if (newRows.length) undoOps.delete = newRows.map((r) => ({ id: r.id }));
  const restore = [...doneRows.map((d) => d.old), ...removeRows].map(snap);
  if (restore.length) undoOps.upsert = restore;
  if (!undoOps.delete && !undoOps.upsert) return { saved: false, note: 'Alle genannten Themen standen schon in der Liste.' };
  const bits = [newRows.length && `${newRows.length} neu`, doneRows.length && `${doneRows.length} abgehakt oder zurückgesetzt`, removeRows.length && `${removeRows.length} entfernt`].filter(Boolean);
  const logWarning = await logChange(ctx, 'change_topics', `Themen ${exam.title || 'Klausur'}: ${bits.join(', ')}`, [undoOps]);
  return { saved: true, added: newRows.map((r) => ({ id: r.id, title: r.title })), warnings: logWarning ? [logWarning] : [] };
}

async function changeSubject(a: Row, ctx: Ctx) {
  const subject = subjectOf(ctx, a.id, 'id');
  const next: Row = { ...subject };
  const parts: string[] = [];
  if (a.points !== undefined) {
    next.points = a.points === null ? null : int(a.points, 0, 15, 'points');
    parts.push(`Note ${next.points ?? 'keine'}`);
  }
  if (a.difficulty !== undefined) {
    next.difficulty = int(a.difficulty, 1, 5, 'difficulty');
    parts.push(`Schwierigkeit ${next.difficulty}`);
  }
  if (a.type !== undefined) {
    if (!['problems', 'knowledge', 'writing'].includes(a.type)) bad('type: problems, knowledge oder writing.');
    next.type = a.type;
    parts.push(`Fachtyp ${a.type}`);
  }
  if (a.status !== undefined) {
    if (!['active', 'drop_q3', 'dropped'].includes(a.status)) bad('status: active, drop_q3 oder dropped.');
    if ((subject.is_advanced || subject.is_exam_subject) && a.status !== 'active') bad('Leistungskurse und Prüfungsfächer lassen sich nicht abwählen.');
    next.status = a.status;
    parts.push(`Status ${a.status}`);
  }
  if (parts.length === 0) bad('Nichts zu ändern: points, difficulty, type oder status angeben.');
  await ok(ctx.db.from('subjects').upsert(next, { onConflict: 'id' }));
  await touchSuggestion(ctx);
  const logWarning = await logChange(ctx, 'change_subject', `Fach ${subject.name}: ${parts.join(', ')}`, [{ table: 'subjects', upsert: [snap(subject)] }]);
  return { saved: true, subject: { id: subject.id, name: subject.name }, changes: parts, warnings: logWarning ? [logWarning] : [] };
}

/* ---------- Werkzeuge ---------- */

interface Tool {
  name: string;
  description: string;
  inputSchema: Row;
  write?: boolean;
  run: (a: Row, ctx: Ctx) => unknown | Promise<unknown>;
}

const noArgs = { type: 'object', properties: {}, additionalProperties: false };
const DATE = { type: 'string', description: 'YYYY-MM-DD' };
const CONFIRM = ' SCHREIBT SOFORT in die App (kein Vormerken). Nur aufrufen, wenn Eric die konkrete Änderung im Chat ausdrücklich bestätigt hat („trag das ein“, „ja, mach das“). Nie auf eigene Initiative.';

const TOOLS: Tool[] = [
  {
    name: 'overview',
    description: 'ZUERST aufrufen. Stand der Study App: heute, Modus (Schule oder Studium), Fächer mit Priorisierungsdaten, kommende Klausuren, gelernte Zeit der letzten 14 Tage, offene Aufgaben, Claudes Plan der nächsten 14 Tage, Energie und Schlaf der letzten 7 Tage, ob ein Vorschlag der App vorliegt, letzte Änderungen.',
    inputSchema: noArgs,
    run: overview,
  },
  { name: 'get_subjects', description: 'Fächer (Schule) oder Module (Studium) mit Id, Typ, Status, Note, Schwierigkeit.', inputSchema: noArgs, run: getSubjects },
  {
    name: 'get_exams',
    description: 'Klausuren/Prüfungen mit Termin, Themenliste, manuellen Überschreibungen (Priorität, Gesamtzeit, Vorlauf) und ob der Termin ein eigener ist (dateIsOwn: gilt vor Lanis).',
    inputSchema: { type: 'object', properties: { includePast: { type: 'boolean', description: 'auch vergangene Klausuren (Standard: nein)' } }, additionalProperties: false },
    run: getExams,
  },
  {
    name: 'get_tasks',
    description: 'Aufgaben und Hausaufgaben (auch aus Lanis) in einem Zeitraum, standardmäßig die offenen von vor 15 Tagen bis in 60 Tage.',
    inputSchema: { type: 'object', properties: { from: DATE, to: DATE, includeDone: { type: 'boolean' } }, additionalProperties: false },
    run: getTasks,
  },
  {
    name: 'get_sessions',
    description: 'Gelernte Fokus-Minuten je Tag und Fach der letzten Tage (Standard 14, höchstens 28).',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: C.readLimit.sessionsDays } }, additionalProperties: false },
    run: getSessions,
  },
  {
    name: 'get_plan',
    description: 'Claudes Lernplan (Blöcke je Tag mit Fach, Minuten, Notiz) für einen Zeitraum (Standard: heute + 13 Tage, höchstens 91 Tage), mit geplanten und gelernten Minuten je Tag und dem Planrahmen.',
    inputSchema: { type: 'object', properties: { from: DATE, to: DATE }, additionalProperties: false },
    run: getPlan,
  },
  {
    name: 'get_schedule',
    description: 'Stundenplan mit Unterrichtsende und Freistunden je Tag (Schule, aus Lanis; Vertretungen nicht enthalten) oder Termine mit gesperrten Zeiten (Studium). Wichtig, um Lernblöcke realistisch zu legen.',
    inputSchema: { type: 'object', properties: { from: DATE, to: DATE }, additionalProperties: false },
    run: getSchedule,
  },
  {
    name: 'get_notes',
    description: 'Zusammenfassungen der letzten Notizen/Arbeitsblätter (Thema und Kernaussagen), optional eines Fachs. Hilft zu wissen, was zuletzt im Unterricht dran war.',
    inputSchema: { type: 'object', properties: { subjectId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: C.readLimit.notes } }, additionalProperties: false },
    run: getNotes,
  },
  {
    name: 'get_grades',
    description: 'Einzelnoten (Notenpunkte 0 bis 15) je Fach und Halbjahr, optional eines Fachs.',
    inputSchema: { type: 'object', properties: { subjectId: { type: 'string' } }, additionalProperties: false },
    run: getGrades,
  },
  {
    name: 'get_app_suggestion',
    description:
      'Der automatische Vorschlag der App (Priorität je Fach, Gesamtzeit und Vorlauf je Klausur, gleichmäßige Tagesverteilung). NACHRANGIG: Rufe ihn erst auf, NACHDEM du deinen eigenen Plan aus den Daten und Erics Wünschen erstellt hast (myPlanSummary verlangt eine Zusammenfassung davon). Lege ihn dann neben deinen Plan, sag Eric die Unterschiede und hinterfrage ihn kritisch. Eric entscheidet, welcher Plan gilt; der Vorschlag der App gewinnt nie von selbst.',
    inputSchema: {
      type: 'object',
      properties: { myPlanSummary: { type: 'string', description: 'Dein eigener Plan in 2 bis 5 Sätzen (Fächer, Minuten, Tage). Pflicht, mindestens 30 Zeichen.' } },
      required: ['myPlanSummary'],
      additionalProperties: false,
    },
    run: getAppSuggestion,
  },
  { name: 'list_changes', description: 'Was Claude zuletzt in der App geändert hat (und ob Eric es zurückgenommen hat).', inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 30 } }, additionalProperties: false }, run: listChanges },
  {
    name: 'set_plan_days',
    write: true,
    description:
      `Lernplan schreiben: setzt für jeden genannten Tag die Blöcke (ersetzt den Tag komplett, nicht genannte Tage bleiben unverändert; leere blocks leeren den Tag). Ein Block = Fach, Minuten (Vielfaches von ${C.minutes.step}, ${C.minutes.min} bis ${C.minutes.max}), optional Klausur und Notiz („Integrale üben, Aufgaben 5 bis 8“). Keine Uhrzeiten. Übersicht: je Fach und Tag möglichst EIN Block, mehrere nur bei klar getrennten Aufgaben; die Notiz kurz halten (ein Satz, höchstens etwa 80 Zeichen, nur Thema und Aufgaben-Nummern), Erklärungen gehören in den Chat. Nur heute und später, höchstens ${C.maxDaysPerCall} Tage, ${C.maxBlocksPerDay} Blöcke je Tag.` + CONFIRM,
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              date: DATE,
              blocks: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    subjectId: { type: 'string', description: 'Id aus get_subjects' },
                    minutes: { type: 'integer' },
                    examId: { type: 'string', description: 'optional: Id aus get_exams (für den Realitätscheck der Klausur)' },
                    note: { type: 'string', description: `was zu tun ist, kurz (ein Satz, etwa 80 Zeichen, hart begrenzt auf ${C.noteMax})` },
                    start: { type: 'string', description: 'optional, nur mit Beta Block-Zeiten: Uhrzeit HH:MM (Berliner Zeit), reine Anzeige und Planungshilfe' },
                  },
                  required: ['subjectId', 'minutes'],
                  additionalProperties: false,
                },
              },
            },
            required: ['date', 'blocks'],
            additionalProperties: false,
          },
        },
      },
      required: ['days'],
      additionalProperties: false,
    },
    run: setPlanDays,
  },
  {
    name: 'start_block',
    write: true,
    description:
      'Beta Block-Zeiten: einen Block von HEUTE starten, wenn Eric jetzt mit ihm anfängt (er sagt „los“). Der Server merkt sich die Startzeit und misst damit die Zeit. Braucht Erics einmal erteilte Erlaubnis für Block-Zeiten (siehe Anweisungen), kein Ja je Block. Die blockId steht in get_plan und overview. Nur aufrufen, wenn der Block wirklich beginnt.',
    inputSchema: { type: 'object', properties: { blockId: { type: 'string', description: 'Id des Blocks aus get_plan oder overview' } }, required: ['blockId'], additionalProperties: false },
    run: startBlock,
  },
  {
    name: 'finish_block',
    write: true,
    description:
      'Beta Block-Zeiten: einen Block beenden, sobald Eric fertig ist. Der Server rechnet Ende minus Start (minus pauseMin) und trägt die gebrauchte Zeit ein; die Differenz zum Plan ist die Bilanz (60 min geplant, 70 gebraucht = 10 min Minus; 50 gebraucht = 10 min Plus). Die Zeit zählt auch als Lernzeit. Mit minutes gibst du die echte Zeit selbst an (wenn Eric sie nennt, der Block nicht gestartet wurde oder die Messung unglaubhaft war). Kein Ja je Block nötig (siehe Anweisungen). Sag Eric danach kurz die Differenz und die Tagesbilanz.',
    inputSchema: {
      type: 'object',
      properties: {
        blockId: { type: 'string' },
        minutes: { type: 'integer', description: `optional: tatsächlich gebrauchte Minuten (0 bis ${C.times.maxActualMin}), ersetzt die Messung` },
        pauseMin: { type: 'integer', description: `optional: Pause in Minuten, die von der gemessenen Zeit abgezogen wird (höchstens ${C.times.maxPauseMin})` },
      },
      required: ['blockId'],
      additionalProperties: false,
    },
    run: finishBlock,
  },
  {
    name: 'reset_block',
    write: true,
    description: 'Beta Block-Zeiten: einen gestarteten oder fertigen Block zurücksetzen (Start, Ende und gebrauchte Zeit weg, die eingetragene Lernzeit auch). Nur nach Erics ausdrücklichem Wunsch, etwa wenn er sich vertippt hat.' + CONFIRM,
    inputSchema: { type: 'object', properties: { blockId: { type: 'string' } }, required: ['blockId'], additionalProperties: false },
    run: resetBlock,
  },
  {
    name: 'clear_plan',
    write: true,
    description: 'Lernplan leeren: löscht alle Blöcke von from bis to (nur heute und später).' + CONFIRM,
    inputSchema: { type: 'object', properties: { from: DATE, to: DATE }, required: ['from'], additionalProperties: false },
    run: clearPlan,
  },
  {
    name: 'set_plan_frame',
    write: true,
    description:
      `Planrahmen ändern: Tageslimit (${C.dailyLimitMin.min} bis ${C.dailyLimitMin.max} min), lernfreie Tage pro Woche (0, 1 = Sonntag, 2 = Sonntag und Mittwoch) und Kapazität einzelner Tage (minutes 0 = fällt aus, null = zurück auf normal). Der Rahmen steuert nur den Vorschlag der App, Claudes Plan steht in den Blöcken (set_plan_days).` + CONFIRM,
    inputSchema: {
      type: 'object',
      properties: {
        dailyLimitMin: { type: 'integer' },
        freeDaysPerWeek: { type: 'integer', enum: [0, 1, 2] },
        dayCapacities: { type: 'array', items: { type: 'object', properties: { date: DATE, minutes: { type: ['integer', 'null'] } }, required: ['date', 'minutes'], additionalProperties: false } },
      },
      additionalProperties: false,
    },
    run: setPlanFrame,
  },
  {
    name: 'change_tasks',
    write: true,
    description: `Aufgaben anlegen (add), ändern (update: Titel, Datum, Minuten, erledigt, Fach) oder löschen (remove). Aufgaben aus Lanis nur abhaken oder verschieben, nicht löschen. Höchstens ${C.maxTasksPerCall} Änderungen pro Auftrag.` + CONFIRM,
    inputSchema: {
      type: 'object',
      properties: {
        add: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, date: DATE, subjectId: { type: 'string' }, minutes: { type: 'integer' } }, required: ['title', 'date'], additionalProperties: false } },
        update: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, date: DATE, minutes: { type: ['integer', 'null'] }, done: { type: 'boolean' }, subjectId: { type: ['string', 'null'] } }, required: ['id'], additionalProperties: false } },
        remove: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    run: changeTasks,
  },
  {
    name: 'change_exam',
    write: true,
    description:
      'Klausur ändern: Termin (date), Titel, Priorität 1 bis 10 (null = automatisch), Gesamtzeit in Stunden (null = automatisch) und Vorlauf in Tagen (null = automatisch). Ein verlegter Termin gilt vor dem Lanis-Datum. Anlegen oder Löschen von Klausuren geht nicht.' + CONFIRM,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        date: DATE,
        title: { type: 'string' },
        priority: { type: ['integer', 'null'] },
        totalHours: { type: ['number', 'null'] },
        startDaysBefore: { type: ['integer', 'null'] },
      },
      required: ['id'],
      additionalProperties: false,
    },
    run: changeExam,
  },
  {
    name: 'change_topics',
    write: true,
    description: `Themenliste einer Klausur: Themen hinzufügen (add: Titel), entfernen (remove: Ids aus get_exams) oder abhaken (setDone). Schon vorhandene Titel werden übersprungen. Höchstens ${C.maxTopicsPerCall} Änderungen.` + CONFIRM,
    inputSchema: {
      type: 'object',
      properties: {
        examId: { type: 'string' },
        add: { type: 'array', items: { type: 'string' } },
        remove: { type: 'array', items: { type: 'string' } },
        setDone: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, done: { type: 'boolean' } }, required: ['id', 'done'], additionalProperties: false } },
      },
      required: ['examId'],
      additionalProperties: false,
    },
    run: changeTopics,
  },
  {
    name: 'change_subject',
    write: true,
    description: 'Fach ändern: Note in Punkten 0 bis 15 (null = keine), Schwierigkeit 1 bis 5, Fachtyp (problems, knowledge, writing) oder Status (active, drop_q3, dropped; Leistungskurse und Prüfungsfächer bleiben active). Wirkt auf die Priorität im Vorschlag der App.' + CONFIRM,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, points: { type: ['integer', 'null'] }, difficulty: { type: 'integer' }, type: { type: 'string', enum: ['problems', 'knowledge', 'writing'] }, status: { type: 'string', enum: ['active', 'drop_q3', 'dropped'] } },
      required: ['id'],
      additionalProperties: false,
    },
    run: changeSubject,
  },
];

const INSTRUCTIONS = [
  'Die Study App ist Erics Lern-App (Deutsch): Klausuren, Fächer, Fokus-Timer, Aufgaben, Noten, Plan. Du liest damit seine echten Daten, planst mit ihm das Lernen und trägst nach seiner Bestätigung den Plan und einige Einstellungen ein.',
  'Ruf zuerst `overview` auf.',
  'PLANEN (so läuft es immer): 1) Lies die Lage (overview, get_exams, get_plan, get_sessions, get_schedule für Schulschluss und Freistunden, bei Bedarf get_tasks, get_notes, get_grades). 2) Frage nach, was du nicht weißt (wie viel Zeit hat Eric wirklich, welche Tage, was ist ihm wichtig). 3) Mach DEINEN EIGENEN Plan: Minuten je Tag und Fach mit einer Notiz, was zu tun ist, realistisch zu Stundenplan, Energie und bisherigem Lernstand, nach Erics Wünschen. 4) ERST DANACH rufst du `get_app_suggestion` auf und sagst Eric, was die App vorschlägt und wo sie von dir abweicht. Der Vorschlag der App ist NACHRANGIG: hinterfrage ihn kritisch (Gesamtzeit zu hoch oder zu niedrig? Gleichverteilung statt Rhythmus? kennt keinen Alltag und keine Energie?), er ersetzt nie deinen Plan. Sagt Eric, er braucht weniger Zeit, gilt das. Rufe den Vorschlag nicht vorher und nicht zur Orientierung ab. 5) Eric sagt, welcher Plan gilt oder was geändert wird. 6) Erst nach seinem ausdrücklichen Ja schreibst du.',
  'SCHREIBEN (set_plan_days, clear_plan, set_plan_frame, change_tasks, change_exam, change_topics, change_subject): NUR wenn Eric es ausdrücklich verlangt oder bestätigt hat („trag das ein“, „ja, mach das“), nachdem du ihm die konkrete Änderung in Worten genannt hast. Nie auf eigene Initiative, nie aus Annahmen. Ein Auftrag pro bestätigter Änderung, nicht doppelt senden. Fasse danach kurz zusammen, was du eingetragen hast.',
  'Anders als bei Overload wird hier SOFORT geschrieben, nicht vorgemerkt: Eric sieht es gleich im Plan und kann jede Änderung 14 Tage lang unter Einstellungen → Claude zurücknehmen. Sag „eingetragen“, wenn das Werkzeug `saved: true` meldet, sonst nicht.',
  'Plan: Ein Block hat Fach, Minuten (Vielfaches von 5) und eine Notiz, Uhrzeiten nur mit der Beta Block-Zeiten. `set_plan_days` ersetzt jeden genannten Tag komplett; nicht genannte Tage bleiben, ein Tag ohne Block gilt als lernfrei. Vergangene Tage lassen sich nicht ändern. Halte den Plan übersichtlich: je Fach und Tag möglichst ein Block, Notizen kurz (ein Satz, etwa 80 Zeichen), Details gehören in den Chat, nicht in die App. Plane Wiederholung und Pausen ein und nimm lieber weniger, dafür sicher machbare Tage. Der Planrahmen (set_plan_frame) steuert nur den Vorschlag der App.',
  'FERIEN: overview.holidays nennt die Schulferien, get_plan und get_schedule markieren Ferientage (holiday). Dann ist kein Unterricht. Plane Ferien nicht von selbst voll: frag Eric, ob und wie viel er in den Ferien lernen will und ob er verreist.',
  'TERMINE: get_plan und get_schedule nennen je Tag routines, feste Termine aus der Daily App (from und to, Berliner Zeit). Plane Lernzeit darum herum, rechne Weg und Pause davor und danach ein und lege keine Uhrzeit hinein.',
  'Fächer: Nutze nur Ids aus get_subjects (je nach Modus Schule oder Studium). Klausuren aus Lanis haben einen Termin der Schule; verschiebst du ihn, gilt Erics Termin vor Lanis. Bewusst NICHT möglich: Klausuren anlegen oder löschen, Fächer anlegen oder löschen, Karteikarten, Korrekturen, Konto und Einstellungen.',
  'BETA BLOCK-ZEITEN (nur wenn `overview.blockTimes.enabled` true ist, sonst ignorieren und Eric nicht damit belästigen): Blöcke dürfen eine Uhrzeit haben (`start`, HH:MM, Berliner Zeit; nur Anzeige, du kennst Stundenplan und Freistunden aus get_schedule und vermeidest Überschneidungen). Wenn Eric mit dir einen Block durcharbeitet, machst du das SELBSTSTÄNDIG und ohne extra Rückfrage (Eric hat das mit dem Einschalten der Beta erlaubt): `start_block`, sobald er beginnt („los“), `finish_block`, sobald er fertig ist; der Server misst die Zeit, du schätzt nie selbst. Die Bilanz ist Plan minus Ist: 60 min geplant und 70 gebraucht sind 10 min im Minus, 50 gebraucht sind 10 min im Plus; die Tagesbilanz ist die Summe der fertigen Blöcke (offene zählen nicht, kein Übertrag auf den nächsten Tag). Sag Eric nach jedem beendeten Block kurz die Differenz und die Tagesbilanz. Meldet `finish_block` `needsMinutes`, frag ihn nach der echten Zeit. Nur Blöcke von heute startest du; ändere beim Umplanen eines Tages mit gestarteten oder fertigen Blöcken nur die übrigen (die anderen bleiben). Diese Erlaubnis gilt nur für start_block und finish_block, alles andere braucht weiter Erics Ja. Die Zeit ist eine Orientierung, kein Urteil: bewerte Eric nicht für Plus oder Minus.',
  'Keine Gesundheits- oder Diagnoseratschläge; Energie und Schlaf aus overview nur als Hinweis auf Erholung benutzen.',
].join('\n');

/* ---------- MCP (JSON-RPC) ---------- */

async function rpc(m: Row, ctx: Ctx): Promise<Row | null> {
  const id = m?.id;
  const okRes = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return err(-32600, 'Invalid Request');
  if (id === undefined || id === null) return null; // Benachrichtigung (notifications/initialized): keine Antwort
  switch (m.method) {
    case 'initialize': {
      const v = m.params?.protocolVersion;
      return okRes({ protocolVersion: SUPPORTED.includes(v) ? v : SUPPORTED[0], capabilities: { tools: {} }, serverInfo: { name: 'study-app', version: VERSION }, instructions: INSTRUCTIONS });
    }
    case 'ping':
      return okRes({});
    case 'tools/list':
      return okRes({
        tools: TOOLS.map(({ write, run: _run, ...t }) => ({
          ...t,
          annotations: write ? { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } : { readOnlyHint: true, openWorldHint: false },
        })),
      });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === m.params?.name);
      if (!tool) return err(-32602, 'Unbekanntes Werkzeug');
      try {
        let text = JSON.stringify(await tool.run(obj(m.params.arguments), ctx));
        if (text.length > C.maxOutputChars) text = text.slice(0, C.maxOutputChars) + '\n…[gekürzt, kleineren Zeitraum wählen]';
        return okRes({ content: [{ type: 'text', text }] });
      } catch (e) {
        // Nur eigene Meldungen gehen an Claude, Datenbankfehler ohne Einzelheiten
        const msg = e instanceof UserError ? e.message : e instanceof Error && e.message.startsWith('Datenbankfehler') ? e.message : 'Interner Fehler';
        return okRes({ isError: true, content: [{ type: 'text', text: msg }] });
      }
    }
    default:
      return err(-32601, 'Method not found');
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const parts = new URL(req.url).pathname.split('/').filter(Boolean);
  const i = parts.indexOf('claude-mcp');
  const given = ((i >= 0 ? parts[i + 1] : parts[parts.length - 1]) || (req.headers.get('authorization') || '').replace(/^Bearer /i, '')).trim();
  if (given.length < 20 || given.length > 200) return reply(401, { error: 'unauthorized' });

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  let link: Row | null;
  try {
    link = await one(db.from('claude_links').select('id, user_id, last_used_at').eq('token_hash', await sha256Hex(given)).maybeSingle());
  } catch {
    return reply(503, { error: 'unavailable' });
  }
  if (!link) return reply(401, { error: 'unauthorized' });
  if (req.method !== 'POST') return reply(405, { error: 'Nur POST' });
  const { data: allowed } = await db.rpc('rate_hit', { p_key: `claude:${link.id}`, p_max: C.maxRequestsPerHour, p_window_seconds: 3600 });
  if (allowed !== true) return reply(429, { error: 'rate_limited' });
  if (!(await isActiveAccount(db, link.user_id))) return reply(401, { error: 'unauthorized' }); // gesperrtes Konto

  let body: Row;
  try {
    body = await req.json();
  } catch {
    return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  if (!link.last_used_at || nowMs() - Date.parse(link.last_used_at) > TOUCH_EVERY_MS) {
    await db.from('claude_links').update({ last_used_at: new Date(nowMs()).toISOString() }).eq('id', link.id);
  }

  // Den Kontext (Fächer, Modus, Rahmen) laden wir erst, wenn ein Werkzeug gebraucht wird, und nur einmal je Anfrage
  let ctxPromise: Promise<Ctx> | null = null;

  const handle = async (m: Row) => {
    if (m?.method === 'tools/call') {
      try {
        ctxPromise ??= loadCtx(db, link.user_id);
        return await rpc(m, await ctxPromise);
      } catch {
        return { jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: 'Die Daten konnten nicht geladen werden.' }] } };
      }
    }
    return await rpc(m, undefined as unknown as Ctx);
  };

  if (Array.isArray(body)) {
    const out = (await Promise.all(body.slice(0, 20).map(handle))).filter((x) => x);
    return out.length ? reply(200, out) : reply(202, null);
  }
  const r = await handle(body);
  return r ? reply(200, r) : reply(202, null);
});
