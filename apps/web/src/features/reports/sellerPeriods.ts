/**
 * Periods to settle commissions. You pick the kind (week, fortnight, month) and step back and forth with arrows.
 * Weeks run Monday to Sunday; fortnights 1–15 and 16–end of month. Days are YYYY-MM-DD.
 */
export type PeriodKind = 'week' | 'fortnight' | 'month' | 'custom';
export type DateRange = { fromDate: string; toDate: string };

export const periodKinds: { id: PeriodKind; label: string }[] = [
  { id: 'week', label: 'Semana' }, { id: 'fortnight', label: 'Quincena' }, { id: 'month', label: 'Mes' }, { id: 'custom', label: 'Elegir fechas' },
];

const months = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

export function shiftDay(day: string, offset: number) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function lastOfMonth(day: string) {
  const date = new Date(day.slice(0, 8) + '01T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return date.toISOString().slice(0, 10);
}

/** The week, fortnight or month that contains «day». */
export function periodContaining(kind: Exclude<PeriodKind, 'custom'>, day: string): DateRange {
  if (kind === 'week') {
    const monday = shiftDay(day, -((new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7));
    return { fromDate: monday, toDate: shiftDay(monday, 6) };
  }
  const first = day.slice(0, 8) + '01';
  if (kind === 'month') return { fromDate: first, toDate: lastOfMonth(day) };
  return Number(day.slice(8)) <= 15 ? { fromDate: first, toDate: day.slice(0, 8) + '15' } : { fromDate: day.slice(0, 8) + '16', toDate: lastOfMonth(day) };
}

/** The previous (-1) or next (+1) period of the same kind. */
export function stepPeriod(kind: Exclude<PeriodKind, 'custom'>, range: DateRange, direction: -1 | 1): DateRange {
  return periodContaining(kind, direction < 0 ? shiftDay(range.fromDate, -1) : shiftDay(range.toDate, 1));
}

const dayMonth = (day: string) => Number(day.slice(8)) + ' de ' + months[Number(day.slice(5, 7)) - 1];
const monthYear = (day: string) => months[Number(day.slice(5, 7)) - 1] + ' ' + day.slice(0, 4);

/** «Semana del 7 al 13 de diciembre», «1.ª quincena de diciembre 2026», «Diciembre 2026». */
export function periodTitle(kind: PeriodKind, range: DateRange) {
  const { fromDate: from, toDate: to } = range;
  if (kind === 'month') return monthYear(from).replace(/^./, (letter) => letter.toUpperCase());
  if (kind === 'fortnight') return (from.endsWith('-01') ? '1.ª' : '2.ª') + ' quincena de ' + monthYear(from);
  if (from === to) return 'El ' + dayMonth(from) + ' de ' + from.slice(0, 4);
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  const start = sameMonth ? String(Number(from.slice(8))) : dayMonth(from) + (from.slice(0, 4) !== to.slice(0, 4) ? ' de ' + from.slice(0, 4) : '');
  return (kind === 'week' ? 'Semana del ' : 'Del ') + start + ' al ' + dayMonth(to);
}

/** «Esta semana», «La semana pasada», «Este mes»… or '' when it is further away. */
export function periodHint(kind: PeriodKind, range: DateRange, today: string) {
  if (kind === 'custom') return '';
  const current = periodContaining(kind, today);
  const previous = stepPeriod(kind, current, -1);
  const names = { week: ['Esta semana', 'La semana pasada'], fortnight: ['Esta quincena', 'La quincena pasada'], month: ['Este mes', 'El mes pasado'] }[kind];
  if (range.fromDate === current.fromDate) return names[0];
  if (range.fromDate === previous.fromDate) return names[1];
  return '';
}
