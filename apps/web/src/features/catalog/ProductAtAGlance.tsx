import { useEffect, useRef, useState } from 'react';
import { api, ApiError, type ExistenceAccess, type ExistenceDetail, type ExistenceRow, type ProductDetail, type Store } from '../../shared/api/client';
import { currencyLabel, posPrice } from '../pos/priceDisplay';

const reasons = ['Conté y hay otra cantidad', 'Se dañó o se perdió', 'Llegó sin pedido'] as const;
const money = (currency: string, value: string) => currencyLabel(currency) + ' ' + posPrice(value).replace(/,00$/, '');

/** «Stock y precio»: what it costs and what is left of each size, with a two-tap correction. */
export function ProductAtAGlance({ detail, branch, revision, onPrices, onLabels, onMovements, onChanged, manage = true, labels = manage }: {
  /** False for who only adds photos: no price or movement actions. */
  manage?: boolean;
  /** Reprinting a lost or torn label is open to the counter too. */
  labels?: boolean;
  detail: ProductDetail; branch: Store; revision: number;
  onPrices: () => void; onLabels: () => void; onMovements: () => void; onChanged: () => void;
}) {
  const product = detail.product;
  const [reload, setReload] = useState(0);
  const [data, setData] = useState<{ key: string; rows?: ExistenceRow[]; access?: ExistenceAccess; currency?: string; error?: string } | null>(null);
  const [fixing, setFixing] = useState<ExistenceRow | null>(null);
  const [notice, setNotice] = useState('');
  const key = [branch.id, product.id, revision, reload].join(':');
  const current = data?.key === key ? data : null;

  useEffect(() => {
    let live = true;
    // Existencias has no product filter: search by name and keep this product's rows.
    void api.existences(branch.id, new URLSearchParams({ q: product.name }).toString()).then((page) => {
      if (live) setData({ key, rows: page.items.filter((row) => row.productId === product.id && row.variantId), access: page.access, currency: page.summary.currency });
    }).catch((cause: unknown) => {
      if (live) setData({ key, error: cause instanceof ApiError && cause.status === 403 ? 'No tenés permiso para ver el stock de esta sucursal.' : 'No pudimos cargar el stock.' });
    });
    return () => { live = false; };
  }, [branch.id, key, product.id, product.name]);

  const rows = (current?.rows ?? []).filter((row) => row.variantStatus !== 'inactive');
  const sizes = rows.map((row) => row.size);
  const label = (row: ExistenceRow) => (row.size && sizes.filter((size) => size === row.size).length > 1 ? [row.size, row.color] : [row.size || row.color]).filter(Boolean).join(' ') || 'Único';
  const prices = rows.map((row) => row.unitPrice).filter((value): value is string => Boolean(value)).sort((a, b) => Number(a) - Number(b));
  const costs = rows.map((row) => row.unitCost).filter((value): value is string => Boolean(value));
  const currency = current?.currency ?? 'ARS';
  const total = rows.reduce((sum, row) => sum + Math.max(0, row.sellable ?? 0), 0);
  const margin = prices.length && costs.length && prices[0] === prices[prices.length - 1] && costs.every((cost) => cost === costs[0])
    ? Number(prices[0]) - Number(costs[0]) : null;

  return <section className="pg" aria-label={'Stock y precio de ' + product.name}>
    <div className="pg-head">
      <div className="pg-price">
        <small>Precio en {branch.name}</small>
        <b>{!current ? '…' : prices.length === 0 ? 'Sin precio' : money(currency, prices[0]) + (prices[0] !== prices[prices.length - 1] ? ' a ' + money(currency, prices[prices.length - 1]) : '')}</b>
        {margin !== null && <span>Te cuesta {money(currency, costs[0])}: ganás {money(currency, margin.toFixed(2))} por prenda.</span>}
      </div>
      <div className="pg-actions">
        {manage && <button type="button" onClick={onPrices}>Cambiar precio</button>}
        {labels && <button type="button" className="pg-ghost" onClick={onLabels}>Imprimir etiquetas</button>}
        {manage && <button type="button" className="pg-ghost" onClick={onMovements}>Ver movimientos</button>}
      </div>
    </div>
    <div className="pg-stock">
      <header><h3>Stock en {branch.name}</h3>{current?.rows && <span>Quedan {total} en total</span>}</header>
      {notice && <p className="pg-note ok" role="status">{notice}</p>}
      {!current && <p className="pg-muted" role="status">Cargando…</p>}
      {current?.error && <p role="alert">{current.error}</p>}
      {current?.rows && rows.length === 0 && <p className="pg-muted">Este producto todavía no tiene talles o colores cargados. Agregalos en «Variantes».</p>}
      {rows.length > 0 && <div className="pg-sizes">{rows.map((row) => {
        const left = Math.max(0, row.sellable ?? 0);
        const tone = left === 0 ? 'out' : row.lowStock || left <= 3 ? 'low' : 'ok';
        return <div key={row.variantId} className={'pg-size ' + tone} aria-current={fixing?.variantId === row.variantId || undefined}>
          <small>{row.size ? 'Talle' : row.color ? 'Color' : 'Variante'}</small>
          <b className="pg-size-name">{label(row)}</b>
          <b className="pg-left">{left === 0 ? 'No hay' : 'Quedan ' + left}</b>
          {!!row.reserved && <small>{row.reserved === 1 ? '1 apartada' : row.reserved + ' apartadas'}</small>}
          {current?.access?.canAdjust && <button type="button" disabled={Boolean(fixing)} onClick={() => { setNotice(''); setFixing(row); }}>Corregir</button>}
        </div>;
      })}</div>}
      {fixing && <StockFix key={fixing.variantId} row={fixing} name={label(fixing)} storeId={branch.id}
        onCancel={() => setFixing(null)}
        onDone={(text) => { setFixing(null); setNotice(text); setReload((value) => value + 1); onChanged(); }} />}
    </div>
  </section>;
}

function StockFix({ row, name, storeId, onCancel, onDone }: {
  row: ExistenceRow; name: string; storeId: string; onCancel: () => void; onDone: (text: string) => void;
}) {
  const [detail, setDetail] = useState<ExistenceDetail | null>(null);
  const [locationId, setLocationId] = useState('');
  const [count, setCount] = useState(0);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const attempt = useRef<{ key: string; delta: number } | null>(null);

  useEffect(() => {
    let live = true;
    void api.existence(storeId, row.variantId ?? '').then((loaded) => {
      if (!live) return;
      setDetail(loaded);
      const place = loaded.locations.find((location) => location.active && location.isSellable) ?? loaded.locations.find((location) => location.active);
      setLocationId(place?.id ?? '');
      setCount(Math.max(0, place?.onHand ?? 0));
    }).catch(() => { if (live) setError('No pudimos leer el stock de este talle.'); });
    return () => { live = false; };
  }, [row.variantId, storeId]);

  const places = detail?.locations.filter((location) => location.active) ?? [];
  const place = places.find((location) => location.id === locationId);
  const before = Math.max(0, place?.onHand ?? 0);
  const delta = count - before;

  async function save() {
    if (!place || !row.variantId || busy) return;
    const operation = attempt.current ?? { key: crypto.randomUUID(), delta };
    attempt.current = operation;
    setBusy(true);
    setError('');
    try {
      if (uncertain) {
        const found = await api.adjustmentResult(storeId, operation.key).then(() => true).catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.status === 404) return false;
          throw cause;
        });
        if (!found) await api.adjustStock({ storeId, locationId: place.id, variantId: row.variantId, delta: operation.delta, reason, expectedRevision: place.revision ?? 'unrecorded' }, operation.key);
      } else {
        await api.adjustStock({ storeId, locationId: place.id, variantId: row.variantId, delta: operation.delta, reason, expectedRevision: place.revision ?? 'unrecorded' }, operation.key);
      }
      attempt.current = null;
      onDone('Listo: ' + (operation.delta > 0 ? 'sumaste ' + operation.delta : 'sacaste ' + -operation.delta) + ' del ' + (row.size ? 'talle ' : '') + name + '.');
    } catch (cause) {
      const ambiguous = !(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500;
      setUncertain(ambiguous);
      if (!ambiguous) attempt.current = null;
      setError(ambiguous ? 'Se cortó la conexión. Tocá de nuevo para comprobar sin sumarlo dos veces.'
        : cause instanceof ApiError && cause.status === 409 ? 'Alguien cambió este stock recién. Cancelá y volvé a corregir.' : cause.message);
    } finally {
      setBusy(false);
    }
  }

  return <div className="pg-fix" role="group" aria-label={'Corregir ' + name}>
    <h4>Corregir {row.size ? 'el talle ' : ''}{name}</h4>
    {!detail && !error && <p className="pg-muted" role="status">Cargando…</p>}
    {detail && places.length > 1 && <label className="pg-place">¿Dónde?<select value={locationId} disabled={busy || uncertain}
      onChange={(event) => { setLocationId(event.target.value); setCount(Math.max(0, places.find((item) => item.id === event.target.value)?.onHand ?? 0)); }}>
      {places.map((location) => <option key={location.id} value={location.id}>{location.name} (hay {Math.max(0, location.onHand ?? 0)})</option>)}</select></label>}
    {detail && <>
      <div className="pg-count"><span>¿Cuántos hay de verdad?</span>
        <span className="pg-stepper">
          <button type="button" aria-label="Uno menos" disabled={busy || uncertain || count === 0} onClick={() => setCount(count - 1)}>−</button>
          <input aria-label="Cantidad real" inputMode="numeric" value={count} disabled={busy || uncertain}
            onChange={(event) => { const value = Number(event.target.value.replace(/\D/g, '')); setCount(Number.isFinite(value) ? Math.min(value, 99999) : 0); }} />
          <button type="button" aria-label="Uno más" disabled={busy || uncertain} onClick={() => setCount(count + 1)}>+</button>
        </span></div>
      <div className="pg-reasons"><span>¿Por qué cambia?</span>
        <div role="group" aria-label="Motivo">{reasons.map((value) => <button key={value} type="button" aria-pressed={reason === value} disabled={busy || uncertain}
          onClick={() => setReason(value)}>{value}</button>)}</div></div>
    </>}
    {error && <p role="alert" className="pg-warn">{error}</p>}
    <div className="pg-fix-actions">
      <button type="button" disabled={!detail || !place || busy || (!uncertain && (delta === 0 || !reason))} onClick={() => void save()}>
        {busy ? 'Guardando…' : uncertain ? 'Comprobar y terminar' : delta === 0 ? 'Cambiá la cantidad' : (delta > 0 ? 'Sumar ' + delta : 'Sacar ' + -delta) + (row.size ? ' del talle ' : ' de ') + name}</button>
      <button type="button" className="pg-link" disabled={busy} onClick={onCancel}>Cancelar</button>
    </div>
  </div>;
}
