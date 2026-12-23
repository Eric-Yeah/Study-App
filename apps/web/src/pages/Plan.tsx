import { HOLIDAY_NAMES, holidayOn, holidaysFor, lessonsOn, routinesOn, routineText, splitFreePeriods, toIsoDate, type Timetable } from '@study/core';
import { ChevronDown, ChevronRight, Plus, Sparkles, Trash2, Utensils } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { BalanceChip } from '../components/BalanceChip';
import { HolidayCard } from '../components/HolidayCard';
import { TimetableGrid } from '../components/TimetableGrid';
import { formatAgendaDay, formatMinutes } from '../lib/format';
import { useRoutines } from '../lib/routines';
import { claudeBlocksFor, examsWithPlans, learnedMinutesOn, type PlanBlockView } from '../state/selectors';
import { useMode } from '../lib/mode';
import { useStore } from '../state/store';

const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
const AGENDA_DAYS = 14;

function schoolInfo(tt: Timetable, date: string) {
  const lessons = lessonsOn(tt, date);
  if (lessons.length === 0) return null;
  const { study, lunch } = splitFreePeriods(tt, date);
  return { until: lessons.reduce((m, l) => (l.end > m ? l.end : m), ''), free: study.length, lunch: lunch.length > 0 };
}

const dayParts = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return {
    dow: new Intl.DateTimeFormat('de-DE', { weekday: 'short' }).format(date).replace('.', ''),
    dom: String(d),
    month: new Intl.DateTimeFormat('de-DE', { month: 'short' }).format(date),
  };
};

/** Eine Karte pro Tag: Claudes Blöcke mit Fach, Minuten und Notiz, dazu Schule und Freistunden. Einzelne Blöcke lassen sich entfernen. */
function DayCard({
  date,
  todayIso,
  blocks,
  timed,
  school,
  holiday,
  appointments,
  onRemove,
}: {
  date: string;
  todayIso: string;
  blocks: PlanBlockView[];
  /** Beta Block-Zeiten an: Uhrzeiten, Status und Tagesbilanz zeigen */
  timed: boolean;
  school: { until: string; free: number; lunch: boolean } | null;
  /** Name der Ferien an diesem Tag */
  holiday: string | null;
  /** Feste Termine aus der Daily App */
  appointments: string[];
  onRemove: (id: string) => void;
}) {
  const { dow, dom, month } = dayParts(date);
  const [open, setOpen] = useState(false);
  const total = blocks.reduce((s, b) => s + b.minutes, 0);
  const finished = blocks.filter((b) => b.delta !== null);
  const balance = finished.reduce((s, b) => s + (b.delta ?? 0), 0);
  const scale = Math.max(total, 120);
  // Pro Fach zusammenfassen, in der Reihenfolge des ersten Blocks. Die Klausur nur nennen, wenn ihr Titel mehr sagt als das Fach.
  const groups: { subject: PlanBlockView['subject']; exam: string | null; minutes: number; blocks: PlanBlockView[] }[] = [];
  for (const b of blocks) {
    let g = groups.find((x) => x.subject.id === b.subject.id);
    if (!g) {
      g = { subject: b.subject, exam: null, minutes: 0, blocks: [] };
      groups.push(g);
    }
    g.blocks.push(b);
    g.minutes += b.minutes;
    const title = b.exam?.title?.trim();
    if (title && !g.exam && !title.toLowerCase().includes(b.subject.name.toLowerCase())) g.exam = title;
  }

  return (
    <article className={`day-card${date === todayIso ? ' today' : ''}${blocks.length === 0 ? ' off' : ''}${open ? ' open' : ''}`}>
      <button type="button" className="day-head" aria-expanded={open} aria-controls={`day-${date}`} disabled={blocks.length === 0} onClick={() => setOpen((o) => !o)}>
        <div className="day-date" aria-hidden="true">
          <span>{dow}</span>
          <b>{dom}</b>
          <small>{month}</small>
        </div>
        <div className="day-title">
          <strong>{formatAgendaDay(date, todayIso)}</strong>
          <span className="hint">
            {school ? `Schule bis ${school.until}` : holiday ?? 'Kein Unterricht'}
            {appointments.length > 0 ? ` · ${appointments.join(' · ')}` : ''}
            {school && school.free > 0 ? ` · ${school.free} ${school.free === 1 ? 'Freistunde' : 'Freistunden'}` : ''}
            {school?.lunch && (
              <>
                {' · '}
                <Utensils size={11} aria-label="Mittagspause" style={{ verticalAlign: '-1px' }} />
              </>
            )}
          </span>
        </div>
        <div className="day-total">
          <b>{total === 0 ? '–' : formatMinutes(total)}</b>
          <small>{total === 0 ? 'nichts geplant' : 'geplant'}</small>
          {timed && finished.length > 0 && <BalanceChip minutes={balance} label="Tagesbilanz" />}
        </div>
        {blocks.length > 0 && <ChevronDown className="day-chev" size={18} aria-hidden="true" />}
      </button>

      <div className="day-bar" aria-hidden="true">
        {blocks.map((b) => (
          <i key={b.id} style={{ width: `${(b.minutes / scale) * 100}%`, background: b.subject.color }} />
        ))}
      </div>

      <div className="day-groups" id={`day-${date}`} hidden={!open}>
        {groups.map((g) => (
          <section key={g.subject.id} className="day-group" style={{ ['--c' as string]: g.subject.color }}>
            <header>
              <i className="dot" style={{ background: g.subject.color }} />
              <strong>{g.subject.name}</strong>
              {g.exam && <em>{g.exam}</em>}
              <b>{formatMinutes(g.minutes)}</b>
            </header>
            <ul>
              {g.blocks.map((b) => (
                <li key={b.id}>
                  <span className="day-min">
                    {formatMinutes(b.minutes)}
                    {timed && b.startTime && <small className="day-time">{b.startTime}</small>}
                  </span>
                  <span className="day-note">
                    {b.note || 'Lernen'}
                    {timed && b.status === 'done' && b.delta !== null && (
                      <span className="day-status">
                        <BalanceChip minutes={b.delta} label={`${b.subject.name}, ${formatMinutes(b.actualMinutes ?? 0)} gebraucht`} />
                      </span>
                    )}
                    {timed && b.status === 'running' && (
                      <span className="day-status">
                        <span className="tag">läuft</span>
                      </span>
                    )}
                  </span>
                  <button type="button" className="btn btn-ghost btn-icon" aria-label={`${b.subject.name}, ${formatMinutes(b.minutes)}, aus dem Plan entfernen`} onClick={() => onRemove(b.id)}>
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </article>
  );
}

export function Plan() {
  const { state, dispatch } = useStore();
  const { isUni, terms } = useMode();
  const today = new Date();
  const todayIso = toIsoDate(today);
  const list = examsWithPlans(state, today);
  const routines = useRoutines();

  const monday = new Date(today);
  monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const week = WEEKDAYS.map((label, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    const iso = toIsoDate(d);
    const blocks = claudeBlocksFor(state, iso);
    return {
      label,
      iso,
      blocks,
      planned: blocks.reduce((s, b) => s + b.minutes, 0),
      learned: learnedMinutesOn(state.sessions, iso),
      isToday: iso === todayIso,
    };
  });
  const max = Math.max(60, ...week.map((w) => Math.max(w.planned, w.learned)));
  const total = week.reduce((s, w) => s + w.planned, 0);

  const upcoming = list.filter((x) => x.plan.daysLeft >= 0).length;
  // Nächste Tage: heute und jeder Tag mit Claudes Blöcken in den nächsten AGENDA_DAYS Tagen
  const agenda = Array.from({ length: AGENDA_DAYS }, (_, i) => {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
    const date = toIsoDate(d);
    return { date, blocks: claudeBlocksFor(state, date) };
  }).filter((d) => d.blocks.length > 0 || d.date === todayIso);
  const hasPlan = state.claudePlan.some((b) => b.date >= todayIso);
  const holidays = isUni ? [] : holidaysFor(state.profile?.federalState);
  const holidayName = (date: string) => {
    const h = holidayOn(holidays, date);
    return h ? HOLIDAY_NAMES[h.kind] : null;
  };

  return (
    <div className="stack" style={{ gap: 22 }}>
      <div className="page-head">
        <div>
          <h1>Plan</h1>
          <p className="sub">Diese Woche geplant: {formatMinutes(total)}</p>
        </div>
        <div className="row">
          <Link className="btn btn-primary" to="/klausur/neu">
            <Plus size={18} aria-hidden="true" /> {terms.newExam}
          </Link>
        </div>
      </div>

      {!hasPlan && (
        <div className="card stack">
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            <Sparkles size={18} aria-hidden="true" />
            <h2>Claude schreibt deinen Plan</h2>
          </div>
          <p className="muted">
            Die App verteilt die Lernzeit nicht mehr von selbst. Du besprichst den Plan mit Claude (Lernzeit, Lerntage, was dran ist), und Claude trägt ihn hier ein.
            Die App liefert nur den Vorschlag mit Priorität und Gesamtzeit, den Claude danebenlegt.
          </p>
          <Link className="btn" to="/einstellungen">
            Claude verbinden
          </Link>
        </div>
      )}

      {!isUni && <HolidayCard />}

      <div className="card">
        <div
          className="wk"
          role="img"
          aria-label={`Wochenübersicht: ${week.map((w) => `${w.label} ${formatMinutes(w.planned)} geplant, ${formatMinutes(w.learned)} gelernt`).join(', ')}`}
        >
          {week.map((w) => (
            <div key={w.iso} className={`wk-col${w.isToday ? ' today' : ''}`}>
              <div className="wk-bars">
                <div className="wk-plan" style={{ height: `${(w.planned / max) * 100}%` }}>
                  {w.blocks.map((b) => (
                    <i key={b.id} style={{ flexGrow: b.minutes, background: b.subject.color }} />
                  ))}
                </div>
                <div className="wk-learned" style={{ height: `${(w.learned / max) * 100}%` }} />
              </div>
              <span className="wk-label">{w.label}</span>
            </div>
          ))}
        </div>
        <div className="legend" style={{ marginTop: 12 }}>
          <span>
            <i style={{ background: 'var(--accent)', opacity: 0.55 }} />
            Geplant (Farbe = Fach)
          </span>
          <span>
            <i style={{ background: 'var(--ok)' }} />
            Gelernt
          </span>
        </div>
      </div>

      <section className="stack">
        <div className="between">
          <h2>Nächste Tage</h2>
          <span className="hint">Plan von Claude, Änderungen besprichst du mit ihm</span>
        </div>
        <div className="days">
          {agenda.map((day) => (
            <DayCard
              key={day.date}
              date={day.date}
              todayIso={todayIso}
              blocks={day.blocks}
              timed={state.betaBlockTimes}
              school={state.timetable ? schoolInfo(state.timetable, day.date) : null}
              holiday={holidayName(day.date)}
              appointments={routinesOn(routines, day.date, holidays).map(routineText)}
              onRemove={(id) => dispatch({ type: 'removeClaudeBlock', id })}
            />
          ))}
        </div>
      </section>

      {isUni ? (
        <Link to="/stundenplan" className="card between" style={{ textDecoration: 'none', color: 'inherit' }}>
          <span>
            <strong>Stundenplan</strong>
            <span className="hint" style={{ display: 'block' }}>
              {state.events.length === 0 ? 'Noch leer: Vorlesungen eintragen oder aus einer Kalenderdatei übernehmen' : `${state.events.length} Termine · Woche, Lücken und gesperrte Zeiten`}
            </span>
          </span>
          <ChevronRight size={18} aria-hidden="true" />
        </Link>
      ) : (
        <TimetableGrid />
      )}

      <Link to="/klausuren" className="card between" style={{ textDecoration: 'none', color: 'inherit' }}>
        <span>
          <strong>{terms.exams}</strong>
          <span className="hint" style={{ display: 'block' }}>
            {upcoming === 0 ? terms.noExam : upcoming === 1 ? `1 ${terms.exam} steht an` : `${upcoming} ${terms.exams} stehen an`} · Fortschritt und Themen{isUni ? '' : ' und Korrektur'}
          </span>
        </span>
        <ChevronRight size={18} aria-hidden="true" />
      </Link>
    </div>
  );
}
