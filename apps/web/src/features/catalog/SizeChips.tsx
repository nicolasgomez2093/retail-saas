import { useEffect, useState } from 'react';
import { api, type ExistenceRow } from '../../shared/api/client';

const cache = new Map<string, Promise<ExistenceRow[]>>();

/** What is left of each size in the branch, as small chips: orange when low, struck through when out. */
export function SizeChips({ storeId, productId, productName, revision }: { storeId: string; productId: string; productName: string; revision: number }) {
  const key = [storeId, productId, revision].join(':');
  const [rows, setRows] = useState<{ key: string; items?: ExistenceRow[]; failed?: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    let request = cache.get(key);
    if (!request) {
      // Existencias has no product filter: search by name and keep this product's rows.
      request = api.existences(storeId, new URLSearchParams({ q: productName }).toString()).then((page) => page.items.filter((row) => row.productId === productId));
      cache.set(key, request);
      request.catch(() => cache.delete(key));
    }
    void request.then((items) => { if (live) setRows({ key, items }); }).catch(() => { if (live) setRows({ key, failed: true }); });
    return () => { live = false; };
  }, [key, productId, productName, storeId]);
  const current = rows?.key === key ? rows : null;
  if (!current) return <span className="size-chips-loading" aria-label="Cargando talles">…</span>;
  if (current.failed || !current.items) return <span className="size-chips-none">—</span>;
  const variants = current.items.filter((row) => row.variantId && row.variantStatus !== 'inactive');
  if (!variants.length) return <span className="size-chips-none">Sin talles cargados</span>;
  const chip = (row: ExistenceRow, label: string, full = label) => {
    const left = row.sellable ?? 0;
    const tone = left <= 0 ? 'out' : row.lowStock || left <= 3 ? 'low' : '';
    return <span key={row.variantId} className={'size-chip ' + tone} title={full + ': ' + (left <= 0 ? 'no hay' : 'quedan ' + left)}>{label} · {Math.max(0, left)}</span>;
  };
  const colors = [...new Set(variants.map((row) => row.color).filter(Boolean))];
  // Several colors: one line per color with its sizes, so the color is read once instead of on every chip.
  if (colors.length > 1 && variants.every((row) => row.size)) {
    return <span className="size-chips grouped">{colors.map((color) => <span key={color} className="size-chips-color">
      <b>{color}</b>{variants.filter((row) => row.color === color).map((row) => chip(row, row.size, row.size + ' ' + color))}
    </span>)}</span>;
  }
  const sizes = variants.map((row) => row.size);
  const repeated = (size: string) => sizes.filter((value) => value === size).length > 1;
  // A size repeated in several colors needs the color to tell them apart; nothing at all reads «Único».
  return <span className="size-chips">{variants.map((row) => chip(row, (row.size && repeated(row.size) ? [row.size, row.color] : [row.size || row.color]).filter(Boolean).join(' ') || 'Único'))}</span>;
}
