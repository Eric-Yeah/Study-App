import { describe, expect, it } from 'vitest';
import {
  blockDelta,
  blockStatus,
  dayBalance,
  elapsedMinutes,
  formatBalance,
  isClockTime,
  plausibleElapsed,
  rangeBalance,
  blocksOn,
  buildSuggestion,
  canUndo,
  examForBlock,
  expectedFromBlocks,
  isIsoDate,
  plannedBySubject,
  plannedMinutes,
  readClaudeBlocks,
  readUndo,
  suggestionStale,
  type ClaudeBlock,
} from './claude';
import { CONFIG } from './config';
import { planExam } from './logic';
import { planAll } from './schedule';
import type { Exam, Subject } from './types';

const subject = (over: Partial<Subject> = {}): Subject => ({
  id: 's1',
  name: 'Mathe',
  color: '#000',
  isAdvanced: false,
  isExamSubject: false,
  status: 'active',
  type: 'problems',
  points: 9,
  difficulty: 3,
  language: 'de',
  ...over,
});
const exam = (over: Partial<Exam> = {}): Exam => ({
  id: 'e1',
  subjectId: 's1',
  title: 'Klausur 2',
  date: '2026-12-20',
  priorityManual: null,
  totalHoursManual: null,
  startDaysManual: null,
  ...over,
});
const block = (over: Partial<ClaudeBlock> = {}): ClaudeBlock => ({ id: 'b1', date: '2026-12-08', subjectId: 's1', examId: null, minutes: 45, note: '', ...over });

describe('isIsoDate', () => {
  it('nimmt nur echte Tage', () => {
    expect(isIsoDate('2026-12-08')).toBe(true);
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-2-3')).toBe(false);
    expect(isIsoDate(20261208)).toBe(false);
  });
});

describe('Planblöcke lesen', () => {
  it('liest Zeilen, verwirft Kaputtes und sortiert nach Tag', () => {
    const rows = [
      { id: 'b', date: '2026-12-09', subject_id: 's1', exam_id: null, minutes: 30, note: 'x' },
      { id: 'a', date: '2026-12-08', subject_id: 's2', exam_id: 'e1', minutes: 60.4, note: null },
      { id: 'c', date: 'kaputt', subject_id: 's1', minutes: 30 },
      { id: 'd', date: '2026-12-08', subject_id: 's1', minutes: 0 },
      null,
      { id: 'e', date: '2026-12-08', minutes: 30 },
    ];
    const out = readClaudeBlocks(rows);
    expect(out.map((b) => b.id)).toEqual(['a', 'b']);
    expect(out[0]).toMatchObject({ examId: 'e1', minutes: 60, note: '' });
    expect(readClaudeBlocks('nope')).toEqual([]);
  });

  it('kürzt zu lange Notizen', () => {
    const [b] = readClaudeBlocks([{ id: 'a', date: '2026-12-08', subject_id: 's1', minutes: 30, note: 'x'.repeat(1000) }]);
    expect(b.note.length).toBe(CONFIG.claude.noteMax);
  });

  it('summiert je Tag und Fach', () => {
    const blocks = [block(), block({ id: 'b2', subjectId: 's2', minutes: 30 }), block({ id: 'b3', minutes: 15 }), block({ id: 'b4', date: '2026-12-09' })];
    expect(plannedMinutes(blocks, '2026-12-08')).toBe(90);
    expect(plannedBySubject(blocks, '2026-12-08')).toEqual({ s1: 60, s2: 30 });
    expect(blocksOn(blocks, '2026-12-09')).toHaveLength(1);
    expect(plannedMinutes(blocks, '2026-12-10')).toBe(0);
  });
});

describe('Klausur zu einem Block', () => {
  const exams = [exam({ id: 'e1', date: '2026-12-20' }), exam({ id: 'e2', date: '2027-01-15' }), exam({ id: 'x', subjectId: 's9', date: '2026-12-10' })];
  it('ausdrücklich genannt, sonst früheste Klausur des Fachs ab dem Tag', () => {
    expect(examForBlock(block({ examId: 'e2' }), exams)).toBe('e2');
    expect(examForBlock(block({ examId: 'weg' }), exams)).toBeNull();
    expect(examForBlock(block({ date: '2026-12-08' }), exams)).toBe('e1');
    expect(examForBlock(block({ date: '2026-12-21' }), exams)).toBe('e2');
    expect(examForBlock(block({ date: '2027-02-01' }), exams)).toBeNull();
    expect(examForBlock(block({ subjectId: 's5' }), exams)).toBeNull();
  });

  it('Soll bis gestern aus dem Plan', () => {
    const blocks = [
      block({ id: '1', date: '2026-12-05', minutes: 60 }),
      block({ id: '2', date: '2026-12-07', minutes: 30, examId: 'e1' }),
      block({ id: '3', date: '2026-12-08', minutes: 45 }), // heute zählt noch nicht
      block({ id: '4', date: '2026-12-22', minutes: 90 }), // gehört zu e2
    ];
    expect(expectedFromBlocks(blocks, exams, 'e1', '2026-12-08')).toEqual({ expectedMin: 90, plannedTotalMin: 135, firstDate: '2026-12-05' });
    expect(expectedFromBlocks(blocks, exams, 'e2', '2026-12-08')).toEqual({ expectedMin: 0, plannedTotalMin: 90, firstDate: '2026-12-22' });
    expect(expectedFromBlocks([], exams, 'e1', '2026-12-08')).toEqual({ expectedMin: 0, plannedTotalMin: 0, firstDate: null });
  });
});

describe('Rückgängig lesen', () => {
  const ok = [
    { table: 'claude_plan_blocks', delete: [{ id: 'a' }, { id: 'b' }] },
    { table: 'tasks', upsert: [{ id: 't1', title: 'Vokabeln', date: '2026-12-09', done: false, minutes: null, subject_id: 's1' }] },
    { table: 'plan_settings', upsert: [{ daily_limit_min: 180, free_days_per_week: 1 }] },
    { table: 'day_overrides', delete: [{ date: '2026-12-09' }], upsert: [{ date: '2026-12-10', capacity_min: 30 }] },
  ];

  it('nimmt gültige Einträge an', () => {
    expect(readUndo(ok)).toHaveLength(4);
  });

  it('lehnt alles ab, was nicht eindeutig harmlos ist', () => {
    expect(readUndo(null)).toBeNull();
    expect(readUndo([])).toBeNull();
    expect(readUndo([{ table: 'accounts', delete: [{ id: 'x' }] }])).toBeNull(); // fremde Tabelle
    expect(readUndo([{ table: 'tasks', delete: [{ title: 'x' }] }])).toBeNull(); // falsche Schlüsselspalte
    expect(readUndo([{ table: 'tasks', delete: [{ id: 'x', title: 'y' }] }])).toBeNull();
    expect(readUndo([{ table: 'tasks', upsert: [{ id: 'x', user_id: 'fremd' }] }])).toBeNull(); // nie eine andere user_id
    expect(readUndo([{ table: 'tasks', upsert: [{ title: 'ohne id' }] }])).toBeNull();
    expect(readUndo([{ table: 'tasks', upsert: [{ id: 'x', 'drop table': 1 }] }])).toBeNull();
    expect(readUndo([{ table: 'tasks', upsert: [{ id: 'x', nested: { a: 1 } }] }])).toBeNull();
    expect(readUndo([{ table: 'tasks' }])).toBeNull(); // leer
    expect(readUndo([{ table: 'tasks', delete: [{ id: 5 }] }])).toBeNull();
    expect(readUndo([...ok, { table: 'tasks', delete: 'x' }])).toBeNull(); // ein ungültiger Eintrag macht alles ungültig
    expect(readUndo([{ table: '__proto__', delete: [{ id: 'x' }] }])).toBeNull();
    expect(readUndo([{ table: 'constructor', delete: [{ id: 'x' }] }])).toBeNull();
  });

  it('begrenzt die Zeilen', () => {
    const many = [{ table: 'claude_plan_blocks', delete: Array.from({ length: 50 }, (_, i) => ({ id: String(i) })) }];
    expect(readUndo(many, 50)).not.toBeNull();
    expect(readUndo(many, 49)).toBeNull();
  });

  it('zurücknehmbar nur frisch, einmal und mit gültigen Daten', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const entry = { createdAt: '2026-12-09T12:00:00Z', undoneAt: null, undo: ok };
    expect(canUndo(entry, now)).toBe(true);
    expect(canUndo({ ...entry, undoneAt: '2026-12-09T13:00:00Z' }, now)).toBe(false);
    expect(canUndo({ ...entry, createdAt: '2026-11-01T12:00:00Z' }, now)).toBe(false);
    expect(canUndo({ ...entry, undo: [{ table: 'accounts', delete: [{ id: 'x' }] }] }, now)).toBe(false);
    expect(canUndo({ ...entry, createdAt: 'kaputt' }, now)).toBe(false);
  });
});

describe('Vorschlag der App', () => {
  const today = new Date(2026, 11, 8); // 8.12.2026
  const settings = { freeDaysPerWeek: 1 as const, dailyLimitMin: 180 };
  const subjects = [subject(), subject({ id: 's2', name: 'Kunst', points: 14, difficulty: 1 })];
  const exams = [exam(), exam({ id: 'e2', subjectId: 's2', title: '', date: '2026-12-14' }), exam({ id: 'old', date: '2026-11-01' })];
  const items = exams.map((e) => {
    const s = subjects.find((x) => x.id === e.subjectId)!;
    return { exam: e, subject: s, plan: planExam(s, e, settings, today), learnedMin: e.id === 'e1' ? 30 : 0 };
  });
  const combined = planAll(
    items
      .filter((x) => x.plan.hasPlan && x.plan.daysLeft > 0)
      .map((x) => ({ examId: x.exam.id, examDate: x.exam.date, startDate: '2026-12-08', totalMin: Math.round(x.plan.totalHours.value * 60), learnedBeforeTodayMin: 0 })),
    { today: '2026-12-08', dailyLimitMin: 180, freeDaysPerWeek: 1 },
  );
  const s = buildSuggestion({ now: '2026-12-08T10:00:00.000Z', today: '2026-12-08', settings, items, combined, subjects });

  it('listet kommende Klausuren nach Datum, vergangene nicht', () => {
    expect(s.exams.map((e) => e.id)).toEqual(['e2', 'e1']);
    expect(s.exams[0]).toMatchObject({ subject: 'Kunst', daysLeft: 6, date: '2026-12-14' });
  });

  it('rechnet in Minuten und zieht Gelerntes ab', () => {
    const e1 = s.exams.find((e) => e.id === 'e1')!;
    expect(e1.totalMin.value).toBe(Math.round(items[0].plan.totalHours.value * 60));
    expect(e1.learnedMin).toBe(30);
    expect(e1.remainingMin).toBe(e1.totalMin.value - 30);
    expect(e1.startDate).toBe('2026-12-' + String(20 - e1.startDaysBefore.value).padStart(2, '0'));
  });

  it('ordnet Fächer nach Priorität, das schwächere zuerst', () => {
    expect(s.subjects.map((x) => x.name)).toEqual(['Mathe', 'Kunst']);
    expect(s.subjects[0].priority).toBeGreaterThan(s.subjects[1].priority);
    expect(s.subjects[0].parts.gradeKnown).toBe(true);
  });

  it('enthält Rahmen, Tage mit Fachnamen und den Hinweis zur Rangfolge', () => {
    expect(s.frame).toEqual({ dailyLimitMin: 180, freeDaysPerWeek: 1 });
    expect(s.days.length).toBeGreaterThan(0);
    expect(s.days[0].blocks.every((b) => ['Mathe', 'Kunst'].includes(b.subject))).toBe(true);
    expect(s.note).toMatch(/nur der automatische Vorschlag/);
    expect(JSON.stringify(s).length).toBeLessThan(60_000);
  });

  it('begrenzt die Tage', () => {
    const short = buildSuggestion({ now: 'x', today: '2026-12-08', settings, items, combined, subjects }, 3);
    expect(short.days).toHaveLength(3);
  });
});

describe('Vorschlag veraltet', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const s = { computedAt: '2026-12-08T10:00:00.000Z', today: '2026-12-08' };
  it('frisch ist nicht veraltet', () => expect(suggestionStale(s, '2026-12-08', now)).toBe(false));
  it('ohne Vorschlag, anderer Tag oder zu alt: veraltet', () => {
    expect(suggestionStale(null, '2026-12-08', now)).toBe(true);
    expect(suggestionStale(s, '2026-12-09', now)).toBe(true);
    expect(suggestionStale({ ...s, computedAt: '2026-12-06T10:00:00.000Z' }, '2026-12-08', now)).toBe(true);
    expect(suggestionStale({ ...s, computedAt: 'kaputt' }, '2026-12-08', now)).toBe(true);
  });
  it('Änderung danach macht ihn veraltet', () => {
    expect(suggestionStale(s, '2026-12-08', now, '2026-12-08T11:00:00.000Z')).toBe(true);
    expect(suggestionStale(s, '2026-12-08', now, '2026-12-08T09:00:00.000Z')).toBe(false);
  });
});

describe('Block-Zeiten und Tagesbilanz (Beta)', () => {
  const block = (over: Partial<ClaudeBlock> = {}): ClaudeBlock => ({ id: 'b', date: '2026-12-08', subjectId: 's1', examId: null, minutes: 60, note: '', ...over });
  const done = (minutes: number, actual: number, date = '2026-12-08'): ClaudeBlock =>
    block({ id: `${date}-${minutes}-${actual}`, date, minutes, startedAt: 1, finishedAt: 2, actualMinutes: actual });

  it('Uhrzeit nur als HH:MM', () => {
    expect(isClockTime('16:00')).toBe(true);
    expect(isClockTime('23:59')).toBe(true);
    expect(isClockTime('24:00')).toBe(false);
    expect(isClockTime('9:00')).toBe(false);
    expect(isClockTime('16:60')).toBe(false);
    expect(isClockTime(null)).toBe(false);
  });

  it('liest die neuen Spalten und kommt mit alten Zeilen zurecht', () => {
    const [a, b] = readClaudeBlocks([
      { id: 'a', date: '2026-12-08', subject_id: 's1', minutes: 60, start_time: '16:00:00', started_at: '2026-12-08T15:00:00Z', finished_at: '2026-12-08T16:10:00Z', actual_minutes: 70 },
      { id: 'b', date: '2026-12-09', subject_id: 's1', minutes: 30 },
    ]);
    expect(a).toMatchObject({ startTime: '16:00', actualMinutes: 70 });
    expect(a.startedAt).toBe(Date.parse('2026-12-08T15:00:00Z'));
    expect(b).toMatchObject({ startTime: null, startedAt: null, finishedAt: null, actualMinutes: null });
  });

  it('Status: offen, läuft, fertig', () => {
    expect(blockStatus(block())).toBe('open');
    expect(blockStatus(block({ startedAt: 1 }))).toBe('running');
    expect(blockStatus(done(60, 60))).toBe('done');
  });

  it('60 min geplant, 70 gebraucht: 10 min im Minus; 50 gebraucht: 10 min im Plus', () => {
    expect(blockDelta(done(60, 70))).toBe(-10);
    expect(blockDelta(done(60, 50))).toBe(10);
    expect(blockDelta(done(60, 60))).toBe(0);
    expect(blockDelta(block({ startedAt: 1 }))).toBeNull();
    expect(blockDelta(block())).toBeNull();
  });

  it('Tagesbilanz zählt nur fertige Blöcke', () => {
    const blocks = [done(60, 70), done(30, 20), block({ id: 'x', minutes: 45 }), block({ id: 'y', minutes: 25, startedAt: 1 }), done(60, 10, '2026-12-09')];
    expect(dayBalance(blocks, '2026-12-08')).toEqual({ balance: 0, done: 2, running: 1, open: 1, plannedDone: 90, actual: 90 });
    expect(dayBalance(blocks, '2026-12-09').balance).toBe(50);
    expect(dayBalance(blocks, '2026-12-10')).toMatchObject({ balance: 0, done: 0, open: 0 });
    expect(rangeBalance(blocks, '2026-12-08', '2026-12-09')).toBe(50);
  });

  it('Anzeige der Bilanz', () => {
    expect(formatBalance(10)).toBe('+10 min');
    expect(formatBalance(-10)).toBe('\u221210 min');
    expect(formatBalance(0)).toBe('±0 min');
    expect(formatBalance(-75)).toBe('\u22121 h 15 min');
    expect(formatBalance(120)).toBe('+2 h');
  });

  it('gebrauchte Zeit aus Start und Ende, Pause abgezogen', () => {
    const t0 = Date.parse('2026-12-08T15:00:00Z');
    expect(elapsedMinutes(t0, t0 + 70 * 60_000)).toBe(70);
    expect(elapsedMinutes(t0, t0 + 70 * 60_000, 10)).toBe(60);
    expect(elapsedMinutes(t0, t0 + 30_000)).toBe(1);
    expect(elapsedMinutes(t0, t0 + 5 * 60_000, 20)).toBe(0);
  });

  it('unglaubhafte Zeiten fallen auf (vergessenes "fertig")', () => {
    expect(plausibleElapsed(70, 60)).toBe(true);
    expect(plausibleElapsed(150, 60)).toBe(true); // bis zum Dreifachen
    expect(plausibleElapsed(200, 60)).toBe(false);
    expect(plausibleElapsed(60, 15)).toBe(true); // kleine Blöcke bekommen Spielraum
    expect(plausibleElapsed(75, 15)).toBe(true);
    expect(plausibleElapsed(90, 15)).toBe(false);
    expect(plausibleElapsed(800, 480)).toBe(false); // nie über dem Höchstwert
  });
});
