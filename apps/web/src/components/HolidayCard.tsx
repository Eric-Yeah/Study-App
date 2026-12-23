import { HOLIDAY_NAMES, holidayDays, holidaysFor, holidayTiming, toIsoDate, upcomingHolidays, type Holiday } from '@study/core';
import { formatDateShort, formatDays, formatInDays } from '../lib/format';
import { useStore } from '../state/store';

/** "23. Dez. bis 12. Jan. 2027" */
export const holidayRange = (h: Holiday) => `${formatDateShort(h.from)} bis ${formatDateShort(h.to)} ${h.to.slice(0, 4)}`;

/** "noch 21 Tage" während der Ferien, sonst "in 3 Tagen" oder "ab morgen". */
export function holidayCountdown(h: Holiday, today: string): string {
  const t = holidayTiming(h, today);
  if (t.running) return t.daysLeft === 1 ? 'letzter Tag' : `noch ${formatDays(t.daysLeft)}`;
  return t.startsIn === 1 ? 'ab morgen' : formatInDays(t.startsIn);
}

/** Ferien im Plan: die laufenden oder nächsten groß, die weiteren zum Aufklappen. */
export function HolidayCard() {
  const { state } = useStore();
  const today = toIsoDate(new Date());
  const [first, ...rest] = upcomingHolidays(holidaysFor(state.profile?.federalState), today);
  if (!first) return null;
  const running = holidayTiming(first, today).running;

  return (
    <div className="card stack" style={{ gap: 10 }}>
      <div className="between">
        <h2>{HOLIDAY_NAMES[first.kind]}</h2>
        <span className={`tag${running ? ' ok' : ''}`}>{holidayCountdown(first, today)}</span>
      </div>
      <p className="muted">
        {holidayRange(first)} · {formatDays(holidayDays(first))} · {state.profile?.federalState}
      </p>
      {rest.length > 0 && (
        <details>
          <summary className="hint">Weitere Ferien</summary>
          <ul className="holiday-list">
            {rest.map((h) => (
              <li key={h.from}>
                <strong>{HOLIDAY_NAMES[h.kind]}</strong>
                <span className="hint">
                  {holidayRange(h)} · {formatDays(holidayDays(h))}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
