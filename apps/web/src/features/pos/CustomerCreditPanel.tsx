import { useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type CustomerCredit } from '../../shared/api/client';
import { decimalInput, minorUnits } from '../../shared/lib/decimal';
import { routeHref } from '../../app/routes';
import { currencyLabel, posPrice } from './priceDisplay';

const titles = { return: 'Le quedó de un cambio o devolución', sale: 'Lo usó en una compra', receivable: 'Pagó fiado', exchange: 'Pagó la diferencia de un cambio', manual: '' };

/** The customer's balance in favour, what made it, and for the owner a way to give some (a raffle, a gift) or take it back. */
export function CustomerCreditPanel({ customerId, storeId, timezone, credit, disabled, onPending, onChanged }: {
  customerId: string; storeId: string; timezone: string; credit: CustomerCredit; disabled: boolean;
  onPending: (locked: boolean) => void; onChanged: (credit: CustomerCredit) => void;
}) {
  const [form, setForm] = useState<'add' | 'remove' | null>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [older, setOlder] = useState<CustomerCredit['items']>([]);
  const [hasMore, setHasMore] = useState<boolean | null>(null);
  // Kept while the result is unknown, so a retry never gives it twice.
  const attempt = useRef<{ key: string; input: Parameters<typeof api.adjustCustomerCredit>[1] } | null>(null);
  const show = (value: string) => currencyLabel(credit.currency) + ' ' + posPrice(value).replace(/,00$/, '');
  const has = minorUnits(credit.balance) > 0n;
  const items = [...credit.items, ...older];
  const dates = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: timezone });
  const locked = busy || uncertain;
  if (!has && !items.length && !credit.canAdjust) return null;

  function open(next: 'add' | 'remove') {
    setForm(next); setAmount(''); setReason(''); setError(''); setNotice('');
  }

  async function run() {
    if (!attempt.current || busy) return;
    setBusy(true);
    setError('');
    onPending(true);
    try {
      const { input, key } = attempt.current;
      const found = await api.adjustCustomerCredit(customerId, input, key);
      attempt.current = null;
      setUncertain(false);
      setForm(null);
      setOlder([]);
      setHasMore(null);
      setNotice((input.remove ? 'Quitaste ' : 'Agregaste ') + show(input.amount) + '.');
      onPending(false);
      onChanged(found);
    } catch (cause) {
      const unknown = !(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500;
      setUncertain(unknown);
      if (unknown) setError('No sabemos si se guardó (se cortó la conexión). Tocá «Comprobar y terminar»: no se agrega dos veces.');
      else { attempt.current = null; onPending(false); setError(cause.message); }
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (locked || !form) return;
    let value: string;
    try { value = decimalInput(amount); } catch { setError('Escribí un monto válido.'); return; }
    if (minorUnits(value) <= 0n) { setError('Escribí un monto mayor que cero.'); return; }
    if (form === 'remove' && minorUnits(value) > minorUnits(credit.balance)) { setError('Tiene ' + show(credit.balance) + ' a favor: no podés quitar más que eso.'); return; }
    attempt.current = { key: crypto.randomUUID(), input: { storeId, amount: value, remove: form === 'remove', reason: reason.trim() } };
    void run();
  }

  async function more() {
    setBusy(true);
    setError('');
    try {
      const page = await api.customerCredit(storeId, customerId, items.length);
      setOlder([...older, ...page.items]);
      setHasMore(page.hasMore);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'No pudimos ver los movimientos.'); } finally { setBusy(false); }
  }

  return <section className="cd-credit-box" aria-label="Saldo a favor">
    <div className={'cd-note cd-owe-line' + (has ? ' ok' : '')}><span>Saldo a favor</span><b>{show(credit.balance)}</b></div>
    {notice && <p role="status">{notice}</p>}
    {credit.canAdjust && !form && <div className="cd-actions">
      <button type="button" className="cd-ghost" disabled={disabled} onClick={() => open('add')}>Agregar saldo a favor</button>
      {has && <button type="button" className="cd-link" disabled={disabled} onClick={() => open('remove')}>Quitar saldo</button>}
    </div>}
    {form && <form className="cd-pay" aria-label={form === 'add' ? 'Agregar saldo a favor' : 'Quitar saldo a favor'} onSubmit={submit}>
      <h3>{form === 'add' ? '¿Cuánto le das?' : '¿Cuánto le quitás?'}</h3>
      <label className="cd-money"><span>$</span><input inputMode="decimal" autoFocus required maxLength={19} value={amount} disabled={locked}
        aria-label="Monto" placeholder="0" onChange={(event) => setAmount(event.target.value)} /></label>
      <label className="cd-reason">¿Por qué?<input required maxLength={200} value={reason} disabled={locked}
        placeholder={form === 'add' ? 'Ej.: sorteo, regalo' : 'Ej.: se cargó de más'} onChange={(event) => setReason(event.target.value)} /></label>
      <p className="cd-muted">No mueve la plata de la caja.</p>
      {error && <p role="alert" className="cd-warn">{error}</p>}
      <div className="cd-actions">
        {uncertain ? <button type="button" className="cd-primary" disabled={busy} onClick={() => void run()}>{busy ? 'Comprobando…' : 'Comprobar y terminar'}</button>
          : <button className="cd-primary" disabled={busy || disabled}>{busy ? 'Guardando…' : form === 'add' ? 'Agregar' : 'Quitar'}</button>}
        {!uncertain && <button type="button" className="cd-link" disabled={busy} onClick={() => setForm(null)}>Cancelar</button>}
      </div>
    </form>}
    {!form && error && <p role="alert" className="cd-warn">{error}</p>}
    {items.length > 0 && <details className="cd-credit-moves"><summary>Ver movimientos del saldo</summary>
      <ul>{items.map((item, index) => <li key={index}>
        <div><b>{item.kind === 'manual' ? item.reason : titles[item.kind]}</b>
          <small>{dates.format(new Date(item.createdAt))} · {item.recordedBy}{item.saleNumber && <> · <a href={routeHref('ventas', new URLSearchParams({ venta: item.saleNumber }))}>Venta N.º {item.saleNumber}</a></>}</small></div>
        <strong data-tone={item.amount.startsWith('-') ? 'out' : 'in'}>{item.amount.startsWith('-') ? '− ' + show(item.amount.slice(1)) : '+ ' + show(item.amount)}</strong>
      </li>)}</ul>
      {(hasMore ?? credit.hasMore) && <button type="button" className="cd-link" disabled={busy} onClick={() => void more()}>Ver más</button>}
    </details>}
  </section>;
}
