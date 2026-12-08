/**
 * Claude-Anbindung (MCP): Claude schreibt den Lernplan selbst (Planblöcke je Tag und Fach), die App rechnet nur noch einen
 * Vorschlag aus Priorität, Gesamtzeit und Vorlauf, den Claude auf Wunsch liest. Reine Funktionen ohne UI, Grenzen in CONFIG.claude.
 * Nur Web-App (die Edge Function claude-mcp prüft ihre Eingaben selbst mit denselben Zahlen aus CONFIG.claude).
 */
import { CONFIG } from './config';
import { priorityBreakdown, subjectPriorityAuto, type ExamPlan } from './logic';
import { addDays, realityCheck, type CombinedPlan, type RealityCheck } from './schedule';
import type { Exam, PlanSettings, Subject } from './types';

/* ---------- Planblöcke ---------- */

/** Ein Lernblock in Claudes Plan: Tag, Fach, optional Klausur, Minuten und eine Notiz ("Integrale üben, Aufgaben 5 bis 8"). */
export interface ClaudeBlock {
  id: string;
  date: string; // YYYY-MM-DD
  subjectId: string;
  examId: string | null;
  minutes: number;
  note: string;
  /** Beta Block-Zeiten: Uhrzeit "HH:MM" (nur Anzeige), Start und Ende (ms, vom Server gesetzt) und die gebrauchten Minuten */
  startTime?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  actualMinutes?: number | null;
}

/** Uhrzeit "HH:MM" (00:00 bis 23:59). */
export const isClockTime = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

const readTime = (v: unknown): number | null => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

export const isIsoDate = (s: unknown): s is string => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

/** Zeilen aus der Datenbank sicher in Blöcke lesen: Unbrauchbares wird verworfen. */
export function readClaudeBlocks(rows: unknown): ClaudeBlock[] {
  if (!Array.isArray(rows)) return [];
  const out: ClaudeBlock[] = [];
  for (const r of rows) {
    if (typeof r !== 'object' || r === null) continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== 'string' || !isIsoDate(o.date) || typeof o.subject_id !== 'string') continue;
    const minutes = Number(o.minutes);
    if (!Number.isFinite(minutes) || minutes <= 0) continue;
    out.push({
      id: o.id,
      date: o.date,
      subjectId: o.subject_id,
      examId: typeof o.exam_id === 'string' ? o.exam_id : null,
      minutes: Math.round(minutes),
      note: typeof o.note === 'string' ? o.note.slice(0, CONFIG.claude.noteMax) : '',
      startTime: typeof o.start_time === 'string' && isClockTime(o.start_time.slice(0, 5)) ? o.start_time.slice(0, 5) : null,
      startedAt: readTime(o.started_at),
      finishedAt: readTime(o.finished_at),
      actualMinutes: Number.isFinite(Number(o.actual_minutes)) && o.actual_minutes !== null ? Math.max(0, Math.round(Number(o.actual_minutes))) : null,
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.subjectId.localeCompare(b.subjectId) || a.id.localeCompare(b.id));
}

export const blocksOn = (blocks: readonly ClaudeBlock[], date: string): ClaudeBlock[] => blocks.filter((b) => b.date === date);

export const plannedMinutes = (blocks: readonly ClaudeBlock[], date: string): number =>
  blocks.reduce((s, b) => (b.date === date ? s + b.minutes : s), 0);

/** Minuten je Fach an einem Tag. */
export function plannedBySubject(blocks: readonly ClaudeBlock[], date: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of blocks) if (b.date === date) out[b.subjectId] = (out[b.subjectId] ?? 0) + b.minutes;
  return out;
}

/**
 * Zu welcher Klausur gehört ein Block? Steht sie im Block, diese. Sonst die früheste Klausur des Fachs am oder nach dem Tag des Blocks.
 * null, wenn das Fach keine passende Klausur hat.
 */
export function examForBlock(block: ClaudeBlock, exams: readonly Pick<Exam, 'id' | 'subjectId' | 'date'>[]): string | null {
  if (block.examId) return exams.some((e) => e.id === block.examId) ? block.examId : null;
  const hit = exams
    .filter((e) => e.subjectId === block.subjectId && e.date >= block.date)
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  return hit?.id ?? null;
}

/** Soll aus Claudes Plan bis gestern für eine Klausur (Minuten) und der erste Tag, an dem etwas geplant ist (null: nichts geplant). */
export function expectedFromBlocks(
  blocks: readonly ClaudeBlock[],
  exams: readonly Pick<Exam, 'id' | 'subjectId' | 'date'>[],
  examId: string,
  today: string,
): { expectedMin: number; plannedTotalMin: number; firstDate: string | null } {
  let expectedMin = 0;
  let plannedTotalMin = 0;
  let firstDate: string | null = null;
  for (const b of blocks) {
    if (examForBlock(b, exams) !== examId) continue;
    plannedTotalMin += b.minutes;
    if (!firstDate || b.date < firstDate) firstDate = b.date;
    if (b.date < today) expectedMin += b.minutes;
  }
  return { expectedMin, plannedTotalMin, firstDate };
}

/** Realitätscheck gegen Claudes Plan: gelernt gegen das, was bis gestern geplant war. */
export function realityFromBlocks(expectedMin: number, learnedMin: number): RealityCheck {
  return realityCheck(expectedMin, learnedMin);
}

/* ---------- Block-Zeiten und Tagesbilanz (Beta) ---------- */

export type BlockStatus = 'open' | 'running' | 'done';

/** offen (nie gestartet), läuft (gestartet, nicht beendet) oder fertig (beendet, mit gebrauchten Minuten). */
export function blockStatus(b: Pick<ClaudeBlock, 'startedAt' | 'finishedAt' | 'actualMinutes'>): BlockStatus {
  if (b.finishedAt && b.actualMinutes != null) return 'done';
  return b.startedAt ? 'running' : 'open';
}

/** Plan minus Ist eines fertigen Blocks: plus, wenn man schneller war, minus, wenn man länger gebraucht hat. null, solange er nicht fertig ist. */
export function blockDelta(b: Pick<ClaudeBlock, 'minutes' | 'startedAt' | 'finishedAt' | 'actualMinutes'>): number | null {
  return blockStatus(b) === 'done' ? b.minutes - (b.actualMinutes ?? 0) : null;
}

export interface DayBalance {
  /** Summe von Plan minus Ist über die fertigen Blöcke (plus = Zeit gespart, minus = länger gebraucht) */
  balance: number;
  done: number;
  running: number;
  open: number;
  /** Plan und Ist der fertigen Blöcke */
  plannedDone: number;
  actual: number;
}

/** Tagesbilanz aus den fertigen Blöcken. Offene und laufende Blöcke zählen nicht mit. */
export function dayBalance(blocks: readonly ClaudeBlock[], date: string): DayBalance {
  const out: DayBalance = { balance: 0, done: 0, running: 0, open: 0, plannedDone: 0, actual: 0 };
  for (const b of blocks) {
    if (b.date !== date) continue;
    const st = blockStatus(b);
    if (st === 'done') {
      out.done += 1;
      out.plannedDone += b.minutes;
      out.actual += b.actualMinutes ?? 0;
      out.balance += b.minutes - (b.actualMinutes ?? 0);
    } else if (st === 'running') out.running += 1;
    else out.open += 1;
  }
  return out;
}

/** Summe der Tagesbilanzen von from bis to (einschließlich). */
export function rangeBalance(blocks: readonly ClaudeBlock[], from: string, to: string): number {
  let sum = 0;
  for (const b of blocks) if (b.date >= from && b.date <= to) sum += blockDelta(b) ?? 0;
  return sum;
}

/** "+10 min", "−10 min", "±0 min". */
export function formatBalance(min: number): string {
  if (min === 0) return '±0 min';
  const abs = Math.abs(min);
  const text = abs >= 60 ? `${Math.floor(abs / 60)} h${abs % 60 ? ` ${abs % 60} min` : ''}` : `${abs} min`;
  return `${min > 0 ? '+' : '\u2212'}${text}`;
}

/** Gebrauchte Minuten zwischen Start und Ende, abzüglich Pause, auf ganze Minuten gerundet (nie unter 0). */
export function elapsedMinutes(startedAtMs: number, nowMs: number, pauseMin = 0): number {
  return Math.max(0, Math.round((nowMs - startedAtMs) / 60_000 - Math.max(0, pauseMin)));
}

/** Ist die gemessene Zeit glaubhaft? Sonst hat man wohl vergessen, "fertig" zu sagen: dann nach der echten Zeit fragen. */
export function plausibleElapsed(elapsedMin: number, plannedMin: number, cfg = CONFIG.claude.times): boolean {
  return elapsedMin <= Math.min(cfg.maxActualMin, Math.max(plannedMin * cfg.overrunFactor, plannedMin + cfg.overrunSlackMin));
}

/* ---------- Rückgängig ---------- */

/** Tabellen, die ein Rückgängig-Eintrag anfassen darf, mit den Spalten, die eine Zeile eindeutig machen (ohne user_id). */
export const UNDO_TABLES = {
  claude_plan_blocks: ['id'],
  tasks: ['id'],
  exams: ['id'],
  exam_topics: ['id'],
  subjects: ['id'],
  plan_settings: [],
  day_overrides: ['date'],
  focus_sessions: ['id'], // Lernzeit, die ein beendeter Block (Beta Block-Zeiten) eingetragen hat
} as const satisfies Record<string, readonly string[]>;

export type UndoTable = keyof typeof UNDO_TABLES;

export interface UndoOp {
  table: UndoTable;
  /** Zeilen löschen (je Eintrag die Schlüsselspalten, z. B. { id }) */
  delete?: Record<string, string>[];
  /** Zeilen wiederherstellen oder zurücksetzen (ganze Zeilen in snake_case, ohne user_id) */
  upsert?: Record<string, unknown>[];
}

const COLUMN = /^[a-z][a-z0-9_]{0,40}$/;
const isTable = (t: unknown): t is UndoTable => typeof t === 'string' && Object.prototype.hasOwnProperty.call(UNDO_TABLES, t);

/**
 * Rückgängig-Daten aus dem Protokoll sicher lesen. Ein einziger ungültiger Eintrag macht alles ungültig (null), damit nie
 * halb zurückgesetzt wird: unbekannte Tabelle, fremde Schlüsselspalten, user_id in einer Zeile, zu viele Zeilen.
 */
export function readUndo(raw: unknown, max: number = CONFIG.claude.maxUndoOps): UndoOp[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) return null;
  const ops: UndoOp[] = [];
  let rows = 0;
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return null;
    const o = item as Record<string, unknown>;
    if (!isTable(o.table)) return null;
    const keys: readonly string[] = UNDO_TABLES[o.table];
    const op: UndoOp = { table: o.table };
    if (o.delete !== undefined) {
      if (!Array.isArray(o.delete)) return null;
      const del: Record<string, string>[] = [];
      for (const d of o.delete) {
        if (typeof d !== 'object' || d === null || Array.isArray(d)) return null;
        const entries = Object.entries(d as Record<string, unknown>);
        if (entries.length !== keys.length || (keys.length === 0 && entries.length !== 0)) return null;
        const clean: Record<string, string> = {};
        for (const [k, v] of entries) {
          if (!keys.includes(k) || typeof v !== 'string' || v.length > 200) return null;
          clean[k] = v;
        }
        del.push(clean);
      }
      rows += del.length;
      if (del.length) op.delete = del;
    }
    if (o.upsert !== undefined) {
      if (!Array.isArray(o.upsert)) return null;
      const up: Record<string, unknown>[] = [];
      for (const r of o.upsert) {
        if (typeof r !== 'object' || r === null || Array.isArray(r)) return null;
        const row = r as Record<string, unknown>;
        for (const [k, v] of Object.entries(row)) {
          if (!COLUMN.test(k) || k === 'user_id') return null;
          if (v !== null && typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
          if (typeof v === 'string' && v.length > 5000) return null;
        }
        // Eine Zeile braucht ihre Schlüsselspalten (außer der einzeiligen Tabelle plan_settings)
        if (!keys.every((k) => typeof row[k] === 'string')) return null;
        up.push(row);
      }
      rows += up.length;
      if (up.length) op.upsert = up;
    }
    if (!op.delete && !op.upsert) return null;
    ops.push(op);
  }
  return rows <= max ? ops : null;
}

/** Gilt ein Protokolleintrag noch als zurücknehmbar? (nicht schon zurückgenommen, nicht älter als CONFIG.claude.undoDays) */
export function canUndo(entry: { createdAt: string; undoneAt: string | null; undo: unknown }, now = Date.now(), cfg = CONFIG.claude): boolean {
  if (entry.undoneAt) return false;
  const t = Date.parse(entry.createdAt);
  if (!Number.isFinite(t) || now - t > cfg.undoDays * 86_400_000) return false;
  return readUndo(entry.undo) !== null;
}

/* ---------- Vorschlag der App (Claude liest ihn auf Wunsch, er ist nachrangig) ---------- */

export interface SuggestionItem {
  exam: Exam;
  subject: Subject;
  plan: ExamPlan;
  /** Seit dem Starttag der Klausur gelernte Minuten */
  learnedMin: number;
}

export interface SuggestionInput {
  /** Jetzt als ISO-Zeitstempel (nur zur Anzeige, wann gerechnet wurde) */
  now: string;
  today: string;
  settings: PlanSettings;
  items: SuggestionItem[];
  /** Verteilung der Klausurzeit auf Tage (planAll), nur als Vorschlag */
  combined: CombinedPlan;
  subjects: Subject[];
}

export interface Suggestion {
  version: 1;
  computedAt: string;
  today: string;
  note: string;
  frame: { dailyLimitMin: number; freeDaysPerWeek: number };
  subjects: {
    id: string;
    name: string;
    status: string;
    priority: number;
    parts: { weighting: number; grade: number; difficulty: number; gradeKnown: boolean };
  }[];
  exams: {
    id: string;
    title: string;
    subject: string;
    subjectId: string;
    date: string;
    daysLeft: number;
    priority: { value: number; auto: number; manual: boolean };
    totalMin: { value: number; auto: number; manual: boolean };
    startDaysBefore: { value: number; auto: number; manual: boolean };
    startDate: string;
    studyDays: number;
    minutesPerStudyDay: number;
    overLimit: boolean;
    notEnoughTime: boolean;
    latestStartDaysBefore: number;
    reviewEveryDays: number;
    learnedMin: number;
    remainingMin: number;
    shortfallMin: number;
  }[];
  days: { date: string; totalMin: number; capacityMin: number; blocks: { examId: string; subject: string; minutes: number; kind: 'study' | 'review' }[] }[];
}

const SUGGESTION_NOTE =
  'Das ist nur der automatische Vorschlag der App (Priorität nach Note, Schwierigkeit und Gewichtung; Gesamtzeit und Vorlauf daraus; Tagesverteilung gleichmäßig). Er kennt weder Erics Alltag noch seine Energie. Erst Claudes eigenen Plan machen, dann diesen Vorschlag danebenlegen und kritisch einordnen.';

/** Den Vorschlag der App als einfaches JSON für Claude zusammenstellen (höchstens 40 Klausuren und 28 Tage). */
export function buildSuggestion(input: SuggestionInput, maxDays = 28): Suggestion {
  const subjectName = new Map(input.subjects.map((s) => [s.id, s.name]));
  const exams = input.items
    .filter((x) => x.plan.daysLeft >= 0)
    .sort((a, b) => a.exam.date.localeCompare(b.exam.date))
    .slice(0, 40)
    .map((x) => {
      const total = Math.round(x.plan.totalHours.value * 60);
      const startDays = x.plan.startDays.value;
      return {
        id: x.exam.id,
        title: x.exam.title,
        subject: x.subject.name,
        subjectId: x.subject.id,
        date: x.exam.date,
        daysLeft: x.plan.daysLeft,
        priority: { value: x.plan.priority.value, auto: x.plan.priority.auto, manual: x.plan.priority.overridden },
        totalMin: { value: total, auto: Math.round(x.plan.totalHours.auto * 60), manual: x.plan.totalHours.overridden },
        startDaysBefore: { value: startDays, auto: x.plan.startDays.auto, manual: x.plan.startDays.overridden },
        startDate: addDays(x.exam.date, -startDays),
        studyDays: x.plan.studyDays,
        minutesPerStudyDay: x.plan.minutesPerStudyDay,
        overLimit: x.plan.overLimit,
        notEnoughTime: x.plan.notEnoughTime,
        latestStartDaysBefore: x.plan.latestStart,
        reviewEveryDays: x.plan.reviewGap,
        learnedMin: Math.max(0, Math.round(x.learnedMin)),
        remainingMin: Math.max(0, total - Math.round(x.learnedMin)),
        shortfallMin: input.combined.shortfall[x.exam.id] ?? 0,
      };
    });
  const subjects = input.subjects
    .map((s) => ({ s, b: priorityBreakdown(s) }))
    .map(({ s, b }) => ({
      id: s.id,
      name: s.name,
      status: b.status,
      priority: subjectPriorityAuto(s),
      parts: {
        weighting: Math.round(b.weighting * 10) / 10,
        grade: Math.round(b.gradeBonus * 10) / 10,
        difficulty: Math.round(b.difficultyBonus * 10) / 10,
        gradeKnown: b.gradeKnown,
      },
    }))
    .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
  const days = input.combined.days.slice(0, maxDays).map((d) => ({
    date: d.date,
    totalMin: d.totalMin,
    capacityMin: d.capacityMin,
    blocks: d.blocks.map((b) => ({
      examId: b.examId,
      subject: subjectName.get(input.items.find((x) => x.exam.id === b.examId)?.subject.id ?? '') ?? '?',
      minutes: b.minutes,
      kind: b.kind,
    })),
  }));
  return {
    version: 1,
    computedAt: input.now,
    today: input.today,
    note: SUGGESTION_NOTE,
    frame: { dailyLimitMin: input.settings.dailyLimitMin, freeDaysPerWeek: input.settings.freeDaysPerWeek },
    subjects,
    exams,
    days,
  };
}

/** Veraltet der gespeicherte Vorschlag? (zu alt, von gestern oder die Function hat danach Daten geändert) */
export function suggestionStale(
  s: { computedAt: string; today: string } | null,
  today: string,
  now: number,
  changedAfter: string | null = null,
  cfg = CONFIG.claude,
): boolean {
  if (!s) return true;
  const t = Date.parse(s.computedAt);
  if (!Number.isFinite(t) || now - t > cfg.suggestionStaleHours * 3_600_000) return true;
  if (s.today !== today) return true;
  return changedAfter !== null && Date.parse(changedAfter) > t;
}
