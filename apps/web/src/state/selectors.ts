import {
  addDays,
  buildSuggestion,
  capacityOverrides,
  daysUntil,
  expectedFromBlocks,
  latestLoadRatio,
  manualTrainingLoad,
  planAll,
  planExam,
  realityFromBlocks,
  blockDelta,
  blockStatus,
  type BlockStatus,
  toIsoDate,
  type CombinedPlan,
  type Exam,
  type ExamPlan,
  type RealityCheck,
  type Subject,
  type Suggestion,
  type WeekData,
} from '@study/core';
import { modeOf } from './scope';
import type { AppState, Checkin, FitnessDay, FocusSession } from './store';

export interface ExamWithPlan {
  exam: Exam;
  subject: Subject;
  plan: ExamPlan;
}

export function examsWithPlans(state: AppState, today = new Date()): ExamWithPlan[] {
  return state.exams
    .map((exam) => {
      const subject = state.subjects.find((s) => s.id === exam.subjectId);
      if (!subject) return null;
      return { exam, subject, plan: planExam(subject, exam, state.plan, today) };
    })
    .filter((x): x is ExamWithPlan => x !== null)
    .sort((a, b) => a.exam.date.localeCompare(b.exam.date));
}

export function upcoming(list: ExamWithPlan[]): ExamWithPlan[] {
  return list.filter((x) => x.plan.daysLeft >= 0);
}

/**
 * Der AUTOMATISCHE Vorschlag der App: verteilt die Gesamtzeit aller kommenden Klausuren auf die Tage. Er steht nicht mehr in der Oberfläche
 * (den Plan schreibt Claude), sondern nur noch im Vorschlag, den Claude über die Anbindung liest (`suggestionFor`).
 */
export function combinedPlan(state: AppState, list: ExamWithPlan[], today = new Date()): CombinedPlan {
  const iso = toIsoDate(today);
  const inputs = list
    .filter((x) => x.plan.hasPlan && x.plan.totalHours.value > 0 && x.plan.daysLeft > 0)
    .map((x) => {
      const startDate = addDays(x.exam.date, -x.plan.startDays.value);
      const reviewDates = new Set<string>();
      x.plan.timeline.forEach((kind, t) => {
        if (kind === 'review') reviewDates.add(addDays(startDate, t));
      });
      return {
        examId: x.exam.id,
        examDate: x.exam.date,
        startDate,
        totalMin: Math.round(x.plan.totalHours.value * 60),
        learnedBeforeTodayMin: Math.max(
          0,
          learnedForExam(state.sessions, x) - learnedMinutesOn(state.sessions, iso, x.subject.id),
        ),
        reviewDates,
      };
    });
  const own = Object.fromEntries(state.dayOverrides.map((o) => [o.date, o.capacityMin]));
  const lastExam = list.reduce((m, x) => (x.exam.date > m ? x.exam.date : m), iso);
  // Studium: Prüfungsphase und vorlesungsfreie Zeit haben mehr Kapazität, gesperrte Zeit (Job, Pendeln) weniger. Eigene Ausfälle gehen vor.
  const overrides =
    modeOf(state) === 'university'
      ? capacityOverrides(iso, daysUntil(lastExam, today), state.study, state.events, state.plan.dailyLimitMin, state.plan.freeDaysPerWeek, own)
      : own;
  return planAll(inputs, {
    today: iso,
    dailyLimitMin: state.plan.dailyLimitMin,
    freeDaysPerWeek: state.plan.freeDaysPerWeek,
    overrides,
  });
}

/** Der Vorschlag der App als JSON für Claude (Priorität, Gesamtzeit, Vorlauf, Tagesverteilung). Die App schreibt ihn in `claude_suggestions`. */
export function suggestionFor(state: AppState, today = new Date()): Suggestion {
  const list = examsWithPlans(state, today);
  return buildSuggestion({
    now: new Date().toISOString(),
    today: toIsoDate(today),
    settings: state.plan,
    items: list.map((x) => ({ ...x, learnedMin: learnedForExam(state.sessions, x) })),
    combined: combinedPlan(state, list, today),
    subjects: state.subjects,
  });
}

/** Ein Lernblock aus Claudes Plan mit Fach und (falls genannt) Klausur. */
export interface PlanBlockView {
  id: string;
  date: string;
  subject: Subject;
  exam: Exam | null;
  minutes: number;
  note: string;
  /** Beta Block-Zeiten: Uhrzeit, Status und gebrauchte Minuten (Differenz: blockDelta) */
  startTime: string | null;
  status: BlockStatus;
  actualMinutes: number | null;
  delta: number | null;
}

/** Claudes Blöcke eines Tages, nur mit bekannten Fächern, nach Fachname geordnet. */
export function claudeBlocksFor(state: Pick<AppState, 'claudePlan' | 'subjects' | 'exams'>, date: string): PlanBlockView[] {
  return state.claudePlan
    .filter((b) => b.date === date)
    .map((b) => {
      const subject = state.subjects.find((s) => s.id === b.subjectId);
      if (!subject) return null;
      return {
        id: b.id,
        date: b.date,
        subject,
        exam: b.examId ? state.exams.find((e) => e.id === b.examId) ?? null : null,
        minutes: b.minutes,
        note: b.note,
        startTime: b.startTime ?? null,
        status: blockStatus(b),
        actualMinutes: b.actualMinutes ?? null,
        delta: blockDelta(b),
      };
    })
    .filter((x): x is PlanBlockView => x !== null)
    // Mit Uhrzeit (Beta Block-Zeiten) nach Uhrzeit, Blöcke ohne Uhrzeit danach nach Fachname
    .sort((a, b) => (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99') || a.subject.name.localeCompare(b.subject.name) || a.id.localeCompare(b.id));
}

/**
 * Soll gegen Ist bis gestern für eine Klausur, gemessen an Claudes Plan: was bis gestern geplant war gegen das, was im Fach seit dem
 * ersten geplanten Tag gelernt wurde. null, wenn Claude für die Klausur nichts geplant hat.
 */
export function realityFor(state: AppState, item: ExamWithPlan, today = new Date()): RealityCheck | null {
  const iso = toIsoDate(today);
  const { expectedMin, plannedTotalMin, firstDate } = expectedFromBlocks(state.claudePlan, state.exams, item.exam.id, iso);
  if (plannedTotalMin === 0 || !firstDate) return null;
  const [y, m, d] = firstDate.split('-').map(Number);
  const from = new Date(y, m - 1, d).getTime();
  const to = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const learned = state.sessions
    .filter((s) => s.subjectId === item.subject.id && s.endedAt >= from && s.endedAt < to)
    .reduce((sum, s) => sum + s.minutes, 0);
  return realityFromBlocks(expectedMin, learned);
}

export function topicsOf(state: AppState, examId: string) {
  const list = state.topics.filter((t) => t.examId === examId);
  return { list, done: list.filter((t) => t.done).length, total: list.length };
}

export function learnedMinutesOn(sessions: FocusSession[], date: string, subjectId?: string): number {
  return sessions
    .filter((s) => toIsoDate(new Date(s.endedAt)) === date && (!subjectId || s.subjectId === subjectId))
    .reduce((sum, s) => sum + s.minutes, 0);
}

/** Gelernte Minuten für ein Fach seit dem Starttag einer Klausur. */
export function learnedForExam(sessions: FocusSession[], item: ExamWithPlan): number {
  const [y, m, d] = item.exam.date.split('-').map(Number);
  const examDay = new Date(y, m - 1, d);
  const start = new Date(examDay);
  start.setDate(start.getDate() - item.plan.startDays.value);
  const end = new Date(examDay);
  end.setDate(end.getDate() + 1);
  return sessions
    .filter((s) => s.subjectId === item.subject.id && s.endedAt >= start.getTime() && s.endedAt < end.getTime())
    .reduce((sum, s) => sum + s.minutes, 0);
}

export function checkinFor(checkins: Checkin[], date: string): Checkin {
  return (
    checkins.find((c) => c.date === date) ?? {
      date,
      energy: null,
      sleepHours: null,
      trainingSessions: null,
      trainingMinutes: null,
      trainingRpe: null,
    }
  );
}

/** Schlaf an einem Tag: Daten aus Overload gehen vor, sonst die Eingabe von Hand. */
export function sleepOn(
  state: Pick<AppState, 'checkins' | 'fitness'>,
  date: string,
): { hours: number | null; source: 'overload' | 'manual' | null } {
  const fit = state.fitness.find((f) => f.date === date);
  if (fit && fit.sleepHours !== null) return { hours: fit.sleepHours, source: 'overload' };
  const h = checkinFor(state.checkins, date).sleepHours;
  return { hours: h, source: h !== null ? 'manual' : null };
}

/** Training an einem Tag: Daten aus Overload gehen vor, sonst die Eingabe von Hand. */
export function trainingOn(
  state: Pick<AppState, 'checkins' | 'fitness'>,
  date: string,
): { sessions: number | null; minutes: number | null; source: 'overload' | 'manual' | null; kinds: string[] } {
  const fit: FitnessDay | undefined = state.fitness.find((f) => f.date === date);
  if (fit) return { sessions: fit.sessions, minutes: fit.minutes, source: 'overload', kinds: fit.kinds };
  const c = checkinFor(state.checkins, date);
  const has = c.trainingSessions !== null || c.trainingMinutes !== null;
  return { sessions: c.trainingSessions, minutes: c.trainingMinutes, source: has ? 'manual' : null, kinds: [] };
}

/**
 * Belastung des Trainings an einem Tag (Dauer mal Anstrengung). Aus Overload, sonst aus der Eingabe von Hand: Dauer und Anstrengung
 * (ohne Angabe schätzt die App eine mittlere). null, wenn es kein Training gibt oder keine Dauer bekannt ist.
 * `set` heißt: die Anstrengung hat jemand eingestellt (in Overload oder hier), sonst ist sie geschätzt.
 */
export function trainingLoadOn(
  state: Pick<AppState, 'checkins' | 'fitness'>,
  date: string,
): { load: number | null; rpe: number | null; set: boolean; source: 'overload' | 'manual' | null } {
  const fit: FitnessDay | undefined = state.fitness.find((f) => f.date === date);
  if (fit && fit.load !== null) return { load: fit.load, rpe: fit.rpe, set: fit.rpeSet === true, source: 'overload' };
  const t = trainingOn(state, date);
  if (t.source === 'overload') return { load: null, rpe: null, set: false, source: 'overload' }; // ältere Overload-Version ohne Belastung
  const manual = t.source === 'manual' ? manualTrainingLoad(t.sessions, t.minutes, checkinFor(state.checkins, date).trainingRpe) : null;
  return manual ? { ...manual, source: 'manual' } : { load: null, rpe: null, set: false, source: t.source };
}

/** 7:28-Verhältnis aus Overload für diesen Tag, siehe latestLoadRatio. */
export const loadRatioOn = (state: Pick<AppState, 'fitness'>, date: string) => latestLoadRatio(state.fitness, date);

/** Rohdaten für den Wochenrückblick. */
export function weekReviewData(state: AppState, anyDayOfWeek: string, today = new Date()): WeekData {
  const todayIso = toIsoDate(today);
  const [y, m, d] = anyDayOfWeek.split('-').map(Number);
  const first = new Date(y, m - 1, d);
  first.setDate(first.getDate() - ((first.getDay() + 6) % 7));
  const dates = Array.from({ length: 7 }, (_, i) => toIsoDate(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i)));
  return {
    weekStart: dates[0],
    today: todayIso,
    subjects: state.subjects.map((s) => ({ id: s.id, name: s.name, color: s.color })),
    sessions: state.sessions.map((s) => ({ date: toIsoDate(new Date(s.endedAt)), subjectId: s.subjectId, minutes: s.minutes })),
    // Geplant ist, was in Claudes Plan steht (nur Tage, die die App geladen hat)
    planned: state.claudePlan
      .filter((b) => dates.includes(b.date))
      .map((b) => ({ date: b.date, subjectId: b.subjectId, minutes: b.minutes })),
    energy: dates.map((date) => ({ date, value: checkinFor(state.checkins, date).energy })),
    sleep: dates.map((date) => ({ date, hours: sleepOn(state, date).hours })),
    training: dates.map((date) => {
      const t = trainingOn(state, date);
      return { date, sessions: t.sessions, minutes: t.minutes };
    }),
    tasks: state.tasks.map((t) => ({ date: t.date, done: t.done })),
    noteDates: state.notes.map((n) => n.lessonDate),
    cardReviewDates: state.cards.flatMap((c) => (c.lastReviewed ? [c.lastReviewed] : [])),
    exams: state.exams.map((e) => ({ date: e.date, title: e.title || state.subjects.find((s) => s.id === e.subjectId)?.name || 'Klausur', subjectId: e.subjectId })),
  };
}
