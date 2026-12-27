import { useEffect, useId, useRef, useState } from 'react';

import { api, ApiError, type SupplierAccount, type SupplierPaymentMethod } from '../../shared/api/client';
import { decimalText, minorUnits } from '../../shared/lib/decimal';
import { FilterChips } from '../../shared/ui/FilterBar';
import { formatAmount } from '../catalog/quickProduct';
import { money, newKey, orderCode, parseCost, statusLabels } from '../purchases/purchaseFormat';
import { paymentMethodLabels, todayIn } from '../purchases/SupplierPayments';
import { addDays, chosenByDefault, percentOf, splitEvenly, spread } from './supplierPayment';

type Draft = { id: string; method: SupplierPaymentMethod; amount: string | null; checkDueOn: string; reference: string };
const newDraft = (method: SupplierPaymentMethod, amount: string | null = null, checkDueOn = ''): Draft => ({ id: newKey(), method, amount, checkDueOn, reference: '' });
const maxTenders = 24;

/**
 * One payment to a supplier. The person ticks the orders and says what they
 * hand over; the spread, oldest order first, is always in view before saving.
 */
export function SupplierPaymentForm({ account, storeId, onCancel, onSaved, onReload }: {
  account: SupplierAccount; storeId: string; onCancel: () => void; onSaved: (account: SupplierAccount, message: string) => void; onReload: () => void;
}) {
  const uid = useId();
  const { currency } = account;
  const today = todayIn(account.timezone);
  const payable = account.orders.filter((order) => order.balance !== null);
  const branches = new Map(payable.map((order) => [order.storeId, order.storeName]));
  const [scope, setScope] = useState(() => branches.size > 1 ? '' : [...branches.keys()][0] ?? '');
  const [picked, setPicked] = useState(() => new Set(payable.filter(chosenByDefault).map((order) => order.id)));
  // An amount left at null follows what is still missing to settle the chosen orders.
  const [tenders, setTenders] = useState<Draft[]>(() => [newDraft('check')]);
  const [discountKind, setDiscountKind] = useState<'amount' | 'percent'>('amount');
  const [discountText, setDiscountText] = useState('');
  const [discountReason, setDiscountReason] = useState('');
  const [useCredit, setUseCredit] = useState(false);
  const [keepCredit, setKeepCredit] = useState(false);
  const [paidOn, setPaidOn] = useState(today);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const key = useRef(newKey());
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  const visible = scope ? payable.filter((order) => order.storeId === scope) : payable;
  const chosen = visible.filter((order) => picked.has(order.id));
  const debt = chosen.reduce((total, order) => total + minorUnits(order.balance!), 0n);
  const parsedDiscount = parseCost(discountText);
  const discount = !discountText.trim() ? 0n : discountKind === 'percent' ? percentOf(discountText, debt)
    : typeof parsedDiscount === 'string' ? minorUnits(parsedDiscount) : null;
  const afterDiscount = discount === null || discount > debt ? 0n : debt - discount;
  const available = minorUnits(account.credit);
  const credit = useCredit ? (available < afterDiscount ? available : afterDiscount) : 0n;
  const toPay = afterDiscount - credit;
  const amounts = tenders.map((tender) => {
    if (tender.amount === null) return null;
    const parsed = parseCost(tender.amount);
    return typeof parsed === 'string' ? minorUnits(parsed) : undefined;
  });
  const typed = amounts.reduce<bigint>((total, cents) => total + (cents ?? 0n), 0n);
  const missing = toPay > typed ? toPay - typed : 0n;
  const cents = amounts.map((amount) => amount === null ? missing : amount);
  const handed = cents.reduce<bigint>((total, amount) => total + (amount ?? 0n), 0n);
  const { covered, leftover } = spread(chosen, discount ?? 0n, credit + handed);
  const remaining = debt - (discount ?? 0n) - credit - handed;

  const filled = tenders.map((tender, index) => ({ ...tender, cents: cents[index] })).filter((tender) => tender.cents !== 0n || tender.amount !== null);
  const issue = discount === null ? (discountKind === 'percent' ? 'Ingresá un descuento entre 0 y 100 %.' : 'Ingresá un descuento válido, por ejemplo 50.000.')
    : discount > debt ? 'El descuento supera lo que debés en las compras elegidas.'
      : filled.some((tender) => tender.cents === undefined || tender.cents === 0n) ? 'Revisá los importes: cada medio de pago tiene que ser mayor a cero.'
        : filled.length === 0 && discount === 0n && credit === 0n ? (payable.length ? 'Elegí al menos una compra o ingresá un importe.' : 'Ingresá el importe que le das.')
          : !paidOn || paidOn > today ? 'La fecha de pago no puede ser futura.'
            : filled.some((tender) => tender.method === 'check' && tender.checkDueOn && tender.checkDueOn < paidOn) ? 'Un cheque no puede cobrarse antes de la fecha del pago.'
              : leftover > 0n && !keepCredit ? 'Estás pagando de más: confirmá que el resto quede a favor.' : '';

  const change = (id: string, values: Partial<Draft>) => { setTenders((list) => list.map((tender) => tender.id === id ? { ...tender, ...values } : tender)); setError(''); };
  // Only the newest row follows the rest: the ones above keep the amount they show.
  const fixed = () => tenders.map((tender, index) => tender.amount === null ? { ...tender, amount: formatAmount(decimalText(cents[index] ?? 0n)) } : tender);
  function toggle(id: string) {
    setPicked((current) => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next; });
    setError('');
  }
  function threeChecks() {
    const parts = splitEvenly(toPay, 3);
    setTenders([30, 60, 90].map((days, index) => newDraft('check', index === 2 ? null : formatAmount(decimalText(parts[index])), addDays(paidOn || today, days))));
    setError('');
  }

  async function submit() {
    if (busy) return;
    if (issue) { setError(issue); return; }
    setBusy(true);
    setError('');
    try {
      const updated = await api.paySupplier(account.supplierId, {
        storeId, paidOn, orders: chosen.map((order) => ({ orderId: order.id, balance: order.balance! })),
        tenders: filled.map((tender) => ({ method: tender.method, amount: decimalText(tender.cents!), reference: tender.reference.trim(),
          ...(tender.method === 'check' && tender.checkDueOn ? { checkDueOn: tender.checkDueOn } : {}) })),
        discount: decimalText(discount ?? 0n), discountReason: discount ? discountReason.trim() : '', creditUsed: decimalText(credit), keepCredit: leftover > 0n && keepCredit, note: note.trim(),
      }, key.current);
      onSaved(updated, handed > 0n ? 'Pago de ' + money(currency, handed) + ' registrado.' : 'Pago registrado.');
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : 'no pudimos registrar el pago';
      setError(text.charAt(0).toUpperCase() + text.slice(1).replace(/\.$/, '') + '.');
      if (cause instanceof ApiError && ['supplier_account_changed', 'supplier_credit_exceeds'].includes(cause.code ?? '')) onReload();
      setBusy(false);
    }
  }

  return <section className="pu sa" aria-labelledby={uid + 'title'}>
    <nav className="pu-breadcrumb" aria-label="Ubicación"><button type="button" className="pu-link" disabled={busy} onClick={onCancel}>← {account.supplierName}</button></nav>
    <header className="pu-head"><div><h2 id={uid + 'title'} ref={heading} tabIndex={-1}>Pagar a {account.supplierName}</h2>
      <p>El pago cancela las compras elegidas, de la más vieja a la más nueva.</p></div></header>
    <div className="pu-layout">
      <div className="pu-main">
        <div className="pu-card">
          <div className="pu-panelhead"><h3>Qué compras pagás</h3>
            {visible.length > 1 && <button type="button" className="pu-link" disabled={busy} onClick={() => {
              const every = chosen.length === visible.length;
              setPicked((current) => { const next = new Set(current); for (const order of visible) { if (every) next.delete(order.id); else next.add(order.id); } return next; });
            }}>{chosen.length === visible.length ? 'Quitar todas' : 'Elegir todas'}</button>}</div>
          {branches.size > 1 && <div className="fb sa-scope"><FilterChips label="Sucursales que cubre el pago" value={scope} disabled={busy} onChange={setScope}
            options={[{ value: '', label: 'Todas las sucursales' }, ...[...branches].map(([value, label]) => ({ value, label }))]} /></div>}
          {visible.length === 0 ? <p className="pu-status">No hay compras con saldo. Lo que pagues queda a favor.</p>
            : <ul className="sa-orders">{visible.map((order) => {
              const part = covered.get(order.id);
              return <li key={order.id} data-picked={part ? true : undefined}><label>
                <input type="checkbox" checked={Boolean(part)} disabled={busy} onChange={() => toggle(order.id)} />
                <span><b>{orderCode(order.number)}</b><small>{new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeZone: account.timezone }).format(new Date(order.orderedAt))}
                  {branches.size > 1 && !scope ? ' · ' + order.storeName : ''}{order.reference ? ' · ' + order.reference : ''}</small>
                  {order.status === 'OPEN' && <span className="pu-pill warning">Sin recibir</span>}
                  {order.status === 'PARTIALLY_RECEIVED' && <span className="pu-pill warning">{statusLabels[order.status]}</span>}</span>
                <span className="sa-order-money"><b>{money(currency, minorUnits(order.balance!))}</b>
                  {part && <small data-tone={part.left === 0n ? 'ok' : 'warning'}>{part.left === 0n ? 'Queda pagada' : 'Queda debiendo ' + money(currency, part.left)}
                    {part.discount > 0n ? ' · descuento ' + money(currency, part.discount) : ''}</small>}</span>
              </label></li>;
            })}</ul>}
        </div>

        <div className="pu-card"><div className="pu-panelhead"><h3>Descuento</h3></div>
          <div className="pu-panelbody sa-discount">
            <div className="fb sa-kind"><FilterChips label="Tipo de descuento" value={discountKind} disabled={busy} onChange={(value) => { setDiscountKind(value); setError(''); }}
              options={[{ value: 'amount', label: 'En pesos' }, { value: 'percent', label: 'En %' }]} /></div>
            <label className="pu-label">{discountKind === 'percent' ? 'Porcentaje' + (discount ? ' (' + money(currency, discount) + ')' : '') : 'Importe'}
              <input value={discountText} inputMode="decimal" autoComplete="off" disabled={busy} placeholder="Sin descuento" onChange={(event) => { setDiscountText(event.target.value); setError(''); }} /></label>
            <label className="pu-label">Motivo
              <input value={discountReason} maxLength={120} disabled={busy} placeholder="Ej. pronto pago" onChange={(event) => setDiscountReason(event.target.value)} /></label>
          </div>
        </div>

        <div className="pu-card"><div className="pu-panelhead"><h3>Con qué pagás</h3>
          {toPay >= 300n && <button type="button" className="pu-link" disabled={busy} onClick={threeChecks}>3 cheques a 30, 60 y 90 días</button>}</div>
          <div className="pu-panelbody">
            {available > 0n && <label className="sa-check"><input type="checkbox" checked={useCredit} disabled={busy} onChange={(event) => { setUseCredit(event.target.checked); setError(''); }} />
              <span>Usar el saldo a favor <small>Tenés {money(currency, available)}</small></span></label>}
            <ol className="sa-drafts">{tenders.map((tender, index) => <li key={tender.id}>
              <label className="pu-label">Medio
                <select value={tender.method} disabled={busy} onChange={(event) => change(tender.id, { method: event.target.value as SupplierPaymentMethod })}>
                  {(['check', 'transfer', 'cash', 'card', 'other'] as const).map((value) => <option key={value} value={value}>{paymentMethodLabels[value]}</option>)}
                </select></label>
              <label className="pu-label">Importe
                <input value={tender.amount ?? (missing > 0n ? formatAmount(decimalText(missing)) : '')} inputMode="decimal" autoComplete="off" disabled={busy}
                  onChange={(event) => change(tender.id, { amount: event.target.value })} /></label>
              {tender.method === 'check' && <label className="pu-label">Se cobra el
                <input type="date" value={tender.checkDueOn} min={paidOn || undefined} max="9999-12-31" disabled={busy} onChange={(event) => change(tender.id, { checkDueOn: event.target.value })} /></label>}
              <label className="pu-label sa-reference">{tender.method === 'check' ? 'N° y banco' : 'Comprobante'}
                <input value={tender.reference} maxLength={80} disabled={busy} placeholder="Opcional" onChange={(event) => change(tender.id, { reference: event.target.value })} /></label>
              {tenders.length > 1 && <button type="button" className="pu-icon" disabled={busy} aria-label={'Quitar medio ' + (index + 1)} onClick={() => setTenders(tenders.filter((item) => item.id !== tender.id))}>×</button>}
            </li>)}</ol>
            {tenders.length < maxTenders && <button type="button" className="pu-btn" disabled={busy} onClick={() => setTenders([...fixed(), newDraft(tenders[tenders.length - 1]?.method ?? 'check')])}>＋ Agregar otro medio</button>}
            <div className="pu-formgrid sa-extra">
              <label>Fecha de pago<input type="date" value={paidOn} max={today} disabled={busy} onChange={(event) => { setPaidOn(event.target.value); setError(''); }} /></label>
              <label>Nota<input value={note} maxLength={300} disabled={busy} placeholder="Opcional" onChange={(event) => setNote(event.target.value)} /></label>
            </div>
          </div>
        </div>
      </div>

      <aside className="pu-side"><div className="pu-card pu-sidebox"><h3>Resumen</h3>
        <ul className="pu-sum">
          <li><span>{chosen.length === 1 ? '1 compra' : chosen.length + ' compras'}</span><b>{money(currency, debt)}</b></li>
          {Boolean(discount) && <li><span>Descuento</span><b>− {money(currency, discount!)}</b></li>}
          {credit > 0n && <li><span>Saldo a favor usado</span><b>− {money(currency, credit)}</b></li>}
          <li className="total"><span>Pagás</span><b>{money(currency, handed)}</b></li>
          {remaining > 0n && <li><span>Queda debiendo</span><b>{money(currency, remaining)}</b></li>}
          {leftover > 0n && <li><span>Queda a favor</span><b>{money(currency, leftover)}</b></li>}
        </ul>
        {leftover > 0n && <label className="sa-check"><input type="checkbox" checked={keepCredit} disabled={busy} onChange={(event) => { setKeepCredit(event.target.checked); setError(''); }} />
          <span>Dejar {money(currency, leftover)} a favor para la próxima</span></label>}
        {error && <p className="pu-alert sa-error" role="alert">{error}</p>}
        <button type="button" className="pu-btn primary wide" disabled={busy} onClick={() => void submit()}>{busy ? 'Registrando…' : 'Registrar pago'}</button>
        <button type="button" className="pu-btn wide" disabled={busy} onClick={onCancel}>Cancelar</button>
        <p className="pu-hint sa-cash">No mueve la caja. Si sale efectivo de la caja, cargalo también como retiro.</p>
      </div></aside>
    </div>
  </section>;
}
