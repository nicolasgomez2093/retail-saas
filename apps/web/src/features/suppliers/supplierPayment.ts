import type { AccountOrder } from '../../shared/api/client';
import { minorUnits } from '../../shared/lib/decimal';

export type Covered = { discount: bigint; paid: bigint; left: bigint };

/**
 * The same spread the server does: discount, credit and then the money, each
 * on the oldest order still open. `orders` come oldest first.
 */
export function spread(orders: Pick<AccountOrder, 'id' | 'balance'>[], discount: bigint, money: bigint) {
  const covered = new Map<string, Covered>();
  for (const order of orders) {
    const balance = order.balance === null ? 0n : minorUnits(order.balance);
    const fromDiscount = discount < balance ? discount : balance;
    const open = balance - fromDiscount;
    const paid = money < open ? money : open;
    discount -= fromDiscount;
    money -= paid;
    covered.set(order.id, { discount: fromDiscount, paid, left: open - paid });
  }
  return { covered, leftover: money };
}

/** Goods not received yet do not enter a payment unless the person ticks them. */
export const chosenByDefault = (order: Pick<AccountOrder, 'balance' | 'status'>) => order.balance !== null && order.status !== 'OPEN';

/** «5» or «7,5» percent of an amount, rounded to the cent; null when invalid. */
export function percentOf(text: string, cents: bigint) {
  const match = /^(\d{1,3})(?:[.,](\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  const hundredths = BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  return hundredths > 10000n ? null : (cents * hundredths + 5000n) / 10000n;
}

/** Equal parts in whole pesos; the last one takes the remainder. */
export function splitEvenly(cents: bigint, parts: number) {
  const each = cents / BigInt(parts) / 100n * 100n;
  return Array.from({ length: parts }, (_, index) => index === parts - 1 ? cents - each * BigInt(parts - 1) : each);
}

export function addDays(day: string, days: number) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
