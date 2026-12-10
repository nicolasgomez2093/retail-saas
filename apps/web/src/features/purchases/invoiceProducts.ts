import type { QuickAttribute, QuickVariantInput } from '../../shared/api/client';

/** A line of the invoice that becomes (a variant of) a new product. */
export type NewLine = { key: number; name: string; size: string; color: string; code: string };
export type NewGroup = { id: string; name: string; lines: NewLine[] };

const clean = (text: string) => text.trim().replace(/\s+/g, ' ');
export const groupId = (name: string) => clean(name).toLocaleLowerCase('es-AR');

/** Lines with the same article name are one product with several variants (size × color). */
export function groupNewProducts(lines: NewLine[]): NewGroup[] {
  const groups = new Map<string, NewGroup>();
  for (const line of lines) {
    const id = groupId(line.name);
    if (!id) continue;
    const group = groups.get(id) ?? { id, name: clean(line.name), lines: [] };
    group.lines.push(line);
    groups.set(id, group);
  }
  return Array.from(groups.values());
}

// A printed code becomes the variant's barcode only when it looks like one (EAN/UPC: 8 to 14 digits).
const barcodeLike = (code: string) => /^\d{8,14}$/.test(code.trim());

/** The quick-creation input for a group: attributes only for what the invoice shows, one variant per combination. */
export function quickVariantsFor(group: NewGroup, price: string | null) {
  const hasSize = group.lines.some((line) => clean(line.size));
  const hasColor = group.lines.some((line) => clean(line.color));
  const attributes: QuickAttribute[] = [
    ...(hasSize ? [{ name: 'Talle', role: 'size' as const }] : []),
    ...(hasColor ? [{ name: 'Color', role: 'color' as const }] : []),
  ];
  const variants: QuickVariantInput[] = [];
  const combination = new Map<string, number>();
  // Line key → position of its variant in `variants` (and in the creation result, which keeps the order).
  const indexOf = new Map<number, number>();
  const codes = new Set<string>();
  for (const line of group.lines) {
    const values = [...(hasSize ? [clean(line.size) || 'Único'] : []), ...(hasColor ? [clean(line.color) || 'Sin color'] : [])];
    const key = values.map((value) => value.toLocaleLowerCase('es-AR')).join('\u0000');
    const known = combination.get(key);
    if (known !== undefined) {
      indexOf.set(line.key, known);
      continue;
    }
    indexOf.set(line.key, variants.length);
    combination.set(key, variants.length);
    const code = line.code.trim();
    const existing = barcodeLike(code) && !codes.has(code);
    if (existing) codes.add(code);
    variants.push({ values, sku: '', barcode: existing ? { mode: 'existing', code } : { mode: 'internal', code: '' }, price, quantity: 0 });
  }
  return { attributes, variants, indexOf };
}
