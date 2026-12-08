import { dayBalance, sessionLength, toIsoDate } from '@study/core';
import { Check, ChevronRight, Play, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ConcentrationCard } from '../components/ConcentrationCard';
import { AbsencesCard } from '../components/AbsencesCard';
import { BalanceChip } from '../components/BalanceChip';
import { SchoolDay } from '../components/SchoolDay';
import { CardsDueCard } from '../components/today/CardsDueCard';
import { NextUpCard } from '../components/today/NextUpCard';
import { PushNudge } from '../components/today/PushNudge';
import { LanisDateNotice } from '../components/LanisDateNotice';
import { StreakRow } from '../components/today/StreakRow';
import { DeadlinesCard } from '../components/today/DeadlinesCard';
import { StudyDay } from '../components/today/StudyDay';
import { useMode } from '../lib/mode';
import { formatDateLong, formatDateShort, formatDays, formatMinutes, uid } from '../lib/format';
import { minutesBySubject, nextUpFor, openTasksFor } from '../state/daily';
import { claudeBlocksFor, examsWithPlans, learnedMinutesOn, upcoming } from '../state/selectors';
import { useStore } from '../state/store';
import { useTimer } from '../timer/TimerProvider';

export function Today() {
  const { state, dispatch } = useStore();
  const timer = useTimer();
  const { isUni, terms } = useMode();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const today = new Date();
  const iso = toIsoDate(today);
  const list = examsWithPlans(state, today);
  const blocks = claudeBlocksFor(state, iso);
  const hasFuturePlan = state.claudePlan.some((b) => b.date > iso);
  const goal = blocks.reduce((s, b) => s + b.minutes, 0);
  const balance = dayBalance(state.claudePlan, iso);
  const learned = learnedMinutesOn(state.sessions, iso);
  const nextExam = upcoming(list)[0];
  const tasks = state.tasks.filter((t) => t.date === iso);
  const overdue = openTasksFor(state, iso).filter((t) => t.date < iso);
  const subjectName = (id: string | null) => state.subjects.find((s) => s.id === id)?.name;
  // Das, was jetzt dran ist, und der Ein-Tipp-Start für die geplanten Blöcke
  const { next, slot } = nextUpFor(state, today, { blocks });
  const learnedBySubject = minutesBySubject(state, iso);
  const plannedBySubject = blocks.reduce<Record<string, number>>((m, b) => ({ ...m, [b.subject.id]: (m[b.subject.id] ?? 0) + b.minutes }), {});
  const startBlock = (subjectId: string) => {
    const remaining = (plannedBySubject[subjectId] ?? 0) - (learnedBySubject[subjectId] ?? 0);
    if (timer.state.status === 'idle') timer.startWith({ subjectId, minutes: sessionLength(state.timer.focusMin, remaining > 0 ? remaining : null, slot) });
    navigate('/fokus');
  };

  const taskRow = (t: (typeof tasks)[number], note?: string) => (
    <div key={t.id} className="task">
      <button
        type="button"
        className="check"
        role="checkbox"
        aria-checked={t.done}
        aria-label={`${t.title} erledigt`}
        onClick={() => dispatch({ type: 'toggleTask', id: t.id })}
      >
        {t.done && <Check size={14} aria-hidden="true" />}
      </button>
      <span style={{ flex: 1 }} className={t.done ? 'done-text' : ''}>
        {t.title}
        {t.subjectId && <span className="hint"> · {subjectName(t.subjectId)}</span>}
        {note && <span className="hint"> · {note}</span>}
      </span>
      <button type="button" className="btn btn-ghost btn-icon" aria-label="Aufgabe löschen" onClick={() => dispatch({ type: 'deleteTask', id: t.id })}>
        <Trash2 size={16} aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <div className="stack" style={{ gap: 20 }}>
      <div className="page-head">
        <div>
          <h1>{state.profile?.name ? `Hallo ${state.profile.name}` : 'Heute'}</h1>
          <p className="sub">{formatDateLong(today)}</p>
        </div>
      </div>

      <NextUpCard next={next} slot={slot} />

      {[5, 6, 0, 1].includes(today.getDay()) && (
        <Link to={today.getDay() === 1 ? '/rueckblick?zurueck=1' : '/rueckblick'} className="card review-teaser">
          <span>
            <strong>{today.getDay() === 1 ? 'Wie war letzte Woche?' : 'Wie war deine Woche?'}</strong>
            <span className="hint"> Wochenrückblick ansehen</span>
          </span>
          <ChevronRight size={18} aria-hidden="true" />
        </Link>
      )}

      <div className="grid cols-2 match">
        <div className="card stack">
          <div className="between">
            <h2>Lernzeit heute</h2>
            <strong>
              {formatMinutes(learned)} / {goal ? formatMinutes(goal) : '–'}
            </strong>
          </div>
          <div className="bar">
            <i style={{ width: `${goal ? Math.min(100, (learned / goal) * 100) : 0}%` }} />
          </div>
          <p className="hint">
            {goal === 0
              ? hasFuturePlan
                ? 'Heute steht kein Lernblock in Claudes Plan.'
                : list.length === 0
                  ? `Heute ist nichts geplant. Lege ${isUni ? 'eine Prüfung' : 'eine Klausur'} an und besprich den Plan mit Claude.`
                  : 'Noch kein Plan. Besprich ihn mit Claude, sobald die Verbindung steht (Einstellungen → Claude).'
              : learned >= goal
                ? 'Tagesziel erreicht.'
                : `Noch ${formatMinutes(goal - learned)} bis zum Tagesziel.`}
          </p>
          <StreakRow />
        </div>

        <div className="stack">
          {nextExam ? (
            <Link to={`/klausur/${nextExam.exam.id}`} className="card stack" style={{ textDecoration: 'none', color: 'inherit', background: 'var(--warn-soft)', borderColor: 'transparent' }}>
              <p className="muted" style={{ color: 'var(--warn)' }}>
                {terms.nextExam}
              </p>
              <div className="between">
                <div>
                  <h2 style={{ color: 'var(--warn)' }}>{nextExam.exam.title || nextExam.subject.name}</h2>
                  <p style={{ color: 'var(--warn)' }}>
                    {nextExam.subject.name} · {formatDateShort(nextExam.exam.date)}
                  </p>
                </div>
                <span className="big-num" style={{ color: 'var(--warn)' }}>
                  {nextExam.plan.daysLeft === 0 ? 'Heute' : formatDays(nextExam.plan.daysLeft)}
                </span>
              </div>
            </Link>
          ) : (
            <div className="card stack">
              <h2>{terms.noExam}</h2>
              <p className="muted">Trag deine nächste {terms.exam} ein, dann kannst du den Plan mit Claude besprechen.</p>
              <Link className="btn" to="/klausur/neu">
                <Plus size={18} aria-hidden="true" /> {terms.newExam}
              </Link>
            </div>
          )}
          {next.kind !== 'cards' && <CardsDueCard />}
        </div>
      </div>

      {isUni ? (
        <>
          <StudyDay />
          <DeadlinesCard />
        </>
      ) : (
        <>
          <LanisDateNotice />

          <SchoolDay />

          <AbsencesCard />
        </>
      )}

      <PushNudge />

      <ConcentrationCard plannedMin={goal} />

      {blocks.length > 0 && (
        <div className="card stack">
          <div className="between">
            <h2>Heute geplant</h2>
            {state.betaBlockTimes && balance.done > 0 && <BalanceChip minutes={balance.balance} label="Tagesbilanz" />}
          </div>
          {blocks.map(({ id, subject, exam, note, minutes, startTime, status, actualMinutes, delta }) => {
            const timed = state.betaBlockTimes;
            const done = timed && status !== 'open' ? status === 'done' : (learnedBySubject[subject.id] ?? 0) >= (plannedBySubject[subject.id] ?? 0);
            return (
              <button key={id} type="button" className="plan-row" onClick={() => startBlock(subject.id)} aria-label={`${subject.name} lernen, ${formatMinutes(minutes)} geplant`}>
                <span className="row" style={{ gap: 10, minWidth: 0 }}>
                  <span className="dot" style={{ background: subject.color }} />
                  <span className={`plan-row-name${done ? ' done-text' : ''}`}>
                    <span>{subject.name}</span>
                    <small>
                      {timed && startTime ? `${startTime} · ` : ''}
                      {note || exam?.title || terms.exam}
                    </small>
                  </span>
                </span>
                <span className="row" style={{ gap: 10, flex: 'none' }}>
                  {timed && status === 'done' && delta !== null ? (
                    <>
                      <span className="muted">{formatMinutes(actualMinutes ?? 0)}</span>
                      <BalanceChip minutes={delta} />
                    </>
                  ) : timed && status === 'running' ? (
                    <span className="tag">läuft</span>
                  ) : (
                    <span className="muted">{done ? 'erledigt' : formatMinutes(minutes)}</span>
                  )}
                  <Play size={16} aria-hidden="true" />
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className="card">
        <h2 style={{ marginBottom: 8 }}>Aufgaben</h2>
        {tasks.length === 0 && overdue.length === 0 && <p className="hint">Noch keine Aufgaben für heute. Über das Plus unten rechts legst du schnell eine an.</p>}
        {overdue.map((t) => taskRow(t, `offen seit ${formatDateShort(t.date)}`))}
        {tasks.map((t) => taskRow(t))}
        <form
          className="row"
          style={{ marginTop: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) return;
            dispatch({ type: 'addTask', task: { id: uid(), title: title.trim(), subjectId: null, minutes: null, date: iso, done: false } });
            setTitle('');
          }}
        >
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Vokabeln Unit 5" aria-label="Neue Aufgabe" />
          <button className="btn" type="submit">
            Hinzufügen
          </button>
        </form>
      </div>
    </div>
  );
}
