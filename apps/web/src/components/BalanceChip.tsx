import { formatBalance } from '@study/core';

/** Plus oder Minus in Minuten (Plan minus Ist). Minus ist nur eine Anzeige, kein Urteil: warme Farbe, keine rote. */
export function BalanceChip({ minutes, label }: { minutes: number; label?: string }) {
  const text = formatBalance(minutes);
  const words = minutes === 0 ? 'genau im Plan' : minutes > 0 ? `${minutes} Minuten im Plus` : `${-minutes} Minuten im Minus`;
  return (
    <span className={`tag${minutes > 0 ? ' ok' : minutes < 0 ? ' warn' : ''}`} aria-label={label ? `${label}: ${words}` : words}>
      {text}
    </span>
  );
}
