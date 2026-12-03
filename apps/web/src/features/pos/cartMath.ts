// Cart amounts in cents, with the same rounding as the server:
// a line discount rounds down to the cent per unit; the whole-cart percent rounds half up per unit.

export type MathLine = { price: string | null; quantity: string; discountPercent?: string };

function cents(amount: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!match) throw new Error('Importe inválido: ' + amount);
  const value = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'));
  return match[1] ? -value : value;
}

export function validQuantity(value: string) {
  const quantity = Number(value);
  return Number.isInteger(quantity) && quantity >= 1 && quantity <= 2147483647;
}

export function validDiscount(value = '') {
  return value === '' || (/^\d{1,2}$/.test(value) && Number(value) <= 80);
}

/** Whole-cart percent typed at the till: an integer from 1 to 50. */
export function validAdjustment(value: string) {
  return /^\d{1,2}$/.test(value) && Number(value) >= 1 && Number(value) <= 50;
}

/** Unit price after the line discount (rounded down to the cent). */
export function discountedUnit(price: string, discountPercent = '') {
  const unit = cents(price);
  return unit - unit * BigInt(Number(discountPercent || 0)) / 100n;
}

/** Applies the whole-cart percent to a unit price, half up to the cent. */
export function adjustUnit(unit: bigint, percent: number) {
  if (!percent) return unit;
  return (unit * BigInt(100 + percent) + 50n) / 100n;
}

function usable(line: MathLine) {
  return line.price !== null && validQuantity(line.quantity) && validDiscount(line.discountPercent);
}

/** Line amount with its own discount and the whole-cart percent. */
export function lineTotal(line: MathLine, percent = 0) {
  if (!usable(line)) return 0n;
  return adjustUnit(discountedUnit(line.price!, line.discountPercent), percent) * BigInt(line.quantity);
}

export type CartTotals = {
  /** At list prices. */
  list: bigint;
  /** After line discounts, before the whole-cart percent. */
  subtotal: bigint;
  /** What the whole-cart percent adds (positive) or takes (negative). */
  adjustment: bigint;
  total: bigint;
};

export function cartTotals(lines: MathLine[], percent = 0): CartTotals {
  let list = 0n, subtotal = 0n, total = 0n;
  for (const line of lines) {
    if (!usable(line)) continue;
    const quantity = BigInt(line.quantity);
    list += cents(line.price!) * quantity;
    subtotal += discountedUnit(line.price!, line.discountPercent) * quantity;
    total += lineTotal(line, percent);
  }
  return { list, subtotal, adjustment: total - subtotal, total };
}

/** For a confirmed sale: each line's unit price before the whole-cart percent, and the cart subtotal. */
export function beforeAdjustment(sale: {
  adjustmentPercent?: number;
  items: { unitPrice: string; quantity: number; discountPercent?: number; listUnitPrice?: string | null }[];
}) {
  const percent = sale.adjustmentPercent ?? 0;
  const units = sale.items.map((item) => !percent || !item.listUnitPrice ? cents(item.unitPrice)
    : discountedUnit(item.listUnitPrice, String(item.discountPercent ?? 0)));
  const subtotal = units.reduce((sum, unit, index) => sum + unit * BigInt(sale.items[index].quantity), 0n);
  return { units, subtotal };
}
