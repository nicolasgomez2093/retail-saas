import { useEffect, useId, useRef, useState } from 'react';

import { api, ApiError, type AccountPayment, type SupplierAccount as Account } from '../../shared/api/client';
import { decimalText, minorUnits } from '../../shared/lib/decimal';
import { moneyText, orderCode, statusLabels, statusTone } from '../purchases/purchaseFormat';
import { dayText, MethodIcon, paymentMethodLabels, todayIn } from '../purchases/SupplierPayments';
import { SupplierPaymentForm } from './SupplierPaymentForm';
import './supplier-account.css';

/** What is owed to one supplier, its credit, and every payment made to them. */
export function SupplierAccount({ supplierId, storeId, active, onChanged }: {
  supplierId: string; storeId: string; active: boolean; onChanged: () => void;
}) {
  const uid = useId();
  const key = supplierId + ':' + storeId;
  const [result, setResult] = useState<{ key: string; account?: Account; error?: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const [paying, setPaying] = useState(false);
  const [voiding, setVoiding] = useState('');
  const [toast, setToast] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const current = result?.key === key ? result : null;
  const account = current?.account;

  useEffect(() => {
    if (!active) return;
    let live = true;
    void api.supplierAccount(storeId, supplierId).then((loaded) => { if (live) setResult({ key, account: loaded }); })
      .catch((cause: unknown) => { if (live) setResult({ key, error: cause instanceof ApiError && cause.status === 403 ? 'No tenés permiso para ver los pagos a proveedores.' : cause instanceof Error ? cause.message : 'No pudimos cargar la cuenta.' }); });
    return () => { live = false; };
  }, [key, storeId, supplierId, revision, active]);
  useEffect(() => {
    if (!toast) return;
    const handle = window.setTimeout(() => setToast(''), 4000);
    return () => window.clearTimeout(handle);
  }, [toast]);

  function changed(updated: Account, message: string) {
    setResult({ key, account: updated });
    setPaying(false);
    setVoiding('');
    setToast(message);
    onChanged();
    requestAnimationFrame(() => heading.current?.focus());
  }

  const back = <nav className="pu-breadcrumb" aria-label="Ubicación"><a href="#/compras/proveedores">← Proveedores</a></nav>;
  if (!account) return <section className="pu">{back}
    {current?.error ? <div className="pu-card pu-panelbody"><p className="pu-alert" role="alert">{current.error}</p>
      <button type="button" className="pu-btn" onClick={() => setRevision((value) => value + 1)}>Reintentar</button></div>
      : <p className="pu-status" role="status">Consultando la cuenta…</p>}
  </section>;

  const { currency } = account;
  const owed = account.orders.filter((order) => order.balance !== null);
  const unknown = account.orders.filter((order) => order.balance === null);
  const debt = owed.reduce((total, order) => total + minorUnits(order.balance!), 0n);
  const debtText = decimalText(debt);
  const stores = new Set(account.orders.map((order) => order.storeId));
  const credit = minorUnits(account.credit);
  const date = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeZone: account.timezone });

  if (paying) return <SupplierPaymentForm account={account} storeId={storeId} onCancel={() => setPaying(false)} onSaved={changed}
    onReload={() => setRevision((value) => value + 1)} />;

  return <section className="pu sa" aria-labelledby={uid + 'title'}>
    {back}
    <header className="pu-head">
      <div><h2 id={uid + 'title'} ref={heading} tabIndex={-1}>{account.supplierName}</h2><p>Lo que le debés y los pagos que le hiciste.</p></div>
      <div className="pu-head-actions">
        <a className="pu-btn" href={'#/compras/ordenes?' + new URLSearchParams({ proveedor: supplierId })}>Ver pedidos</a>
        {account.canManage && <button type="button" className="pu-btn primary" onClick={() => setPaying(true)}>＋ Registrar pago</button>}
      </div>
    </header>
    <dl className="pu-pay-totals sa-totals">
      <div data-tone={debt > 0n ? 'warning' : 'ok'}><dt>Le debés</dt><dd>{debt > 0n ? moneyText(currency, debtText) : 'Nada ✓'}</dd></div>
      <div data-tone={credit > 0n ? 'ok' : undefined}><dt>Saldo a favor</dt><dd>{moneyText(currency, account.credit)}</dd></div>
      <div><dt>Compras con saldo</dt><dd>{owed.length}</dd></div>
    </dl>

    <div className="pu-card">
      <div className="pu-panelhead"><div><h3>Compras sin pagar</h3><p>De la más vieja a la más nueva{stores.size > 1 ? ', de todas tus sucursales' : ''}.</p></div></div>
      {account.orders.length === 0 ? <div className="pu-empty"><h3>No le debés nada</h3><p>Si le adelantás plata, registrala como pago y queda a favor.</p></div>
        : <div className="pu-table-wrap"><table className="pu-table">
          <thead><tr><th scope="col">Compra</th>{stores.size > 1 && <th scope="col">Sucursal</th>}<th scope="col">Estado</th><th scope="col" className="num">Total</th><th scope="col" className="num">Saldo</th></tr></thead>
          <tbody>{account.orders.map((order) => <tr key={order.id}>
            <th scope="row">{orderCode(order.number)}<small>{date.format(new Date(order.orderedAt))}{order.reference ? ' · ' + order.reference : ''}</small></th>
            {stores.size > 1 && <td data-label="Sucursal">{order.storeName}</td>}
            <td data-label="Estado"><span className={'pu-pill ' + statusTone[order.status]}>{statusLabels[order.status]}</span></td>
            <td data-label="Total" className="num">{order.payable === null ? 'Sin total' : moneyText(currency, order.payable)}</td>
            <td data-label="Saldo" className="num"><b>{order.balance === null ? '—' : moneyText(currency, order.balance)}</b></td>
          </tr>)}</tbody>
        </table></div>}
      {unknown.length > 0 && <p className="pu-status">{unknown.length === 1 ? 'Una compra tiene' : unknown.length + ' compras tienen'} renglones sin costo: no sabemos cuánto debés por {unknown.length === 1 ? 'ella' : 'ellas'}. Podés pagarla{unknown.length === 1 ? '' : 's'} desde el pedido.</p>}
    </div>

    <div className="pu-card sa-history">
      <div className="pu-panelhead"><div><h3>Pagos</h3>{account.morePayments && <p>Los últimos {account.payments.length}.</p>}</div></div>
      <div className="pu-panelbody">
        {account.payments.length === 0 ? <p className="pu-hint">Todavía no registraste pagos a este proveedor.</p>
          : <ul className="sa-payments">{account.payments.map((payment) => <PaymentItem key={payment.id} payment={payment} account={account} storeId={storeId}
            voiding={voiding} onVoiding={setVoiding} onChanged={changed} />)}</ul>}
      </div>
    </div>
    {toast && <p className="pu-toast" role="status">{toast}</p>}
  </section>;
}

function PaymentItem({ payment, account, storeId, voiding, onVoiding, onChanged }: {
  payment: AccountPayment; account: Account; storeId: string; voiding: string; onVoiding: (id: string) => void;
  onChanged: (account: Account, message: string) => void;
}) {
  const { currency } = account;
  const today = todayIn(account.timezone);
  const live = payment.tenders.filter((tender) => !tender.voidedAt);
  const total = (payment.voidedAt ? payment.tenders : live).reduce((sum, tender) => sum + minorUnits(tender.amount), 0n);
  const totalText = decimalText(total);
  const discount = minorUnits(payment.discount) > 0n;
  const credit = minorUnits(payment.creditUsed) > 0n;
  return <li data-voided={payment.voidedAt ? true : undefined}>
    <div className="sa-payment-head">
      <div><b>{total > 0n ? moneyText(currency, totalText) : discount ? 'Descuento de ' + moneyText(currency, payment.discount) : 'Saldo a favor usado'}</b>
        <small>{dayText(payment.paidOn)}{payment.orders.length > 0 ? ' · ' + payment.orders.map((order) => orderCode(order.number)).join(', ') : ' · a cuenta'}{payment.note ? ' · ' + payment.note : ''}</small></div>
      {payment.voidedAt ? <span className="pu-pill danger">Anulado</span>
        : payment.canVoid && voiding !== payment.id && <button type="button" className="pu-link danger" onClick={() => onVoiding(payment.id)}
          aria-label={'Anular el pago del ' + dayText(payment.paidOn) + ' completo'}>Anular pago</button>}
    </div>
    <ul className="sa-tenders">
      {payment.tenders.map((tender) => <li key={tender.id} data-voided={tender.voidedAt ? true : undefined}>
        <span className="pu-pay-icon" data-method={tender.method} aria-hidden="true"><MethodIcon method={tender.method} /></span>
        <div><b>{paymentMethodLabels[tender.method]}{tender.reference ? ' · ' + tender.reference : ''}</b>
          <small>{tender.voidedAt ? 'Anulado: ' + tender.voidReason : tender.checkDueOn ? (tender.checkDueOn > today ? 'Se cobra el ' : 'Se cobraba el ') + dayText(tender.checkDueOn) : ''}</small></div>
        <span className="pu-pay-amount">{moneyText(currency, tender.amount)}</span>
        {payment.kind === 'supplier' && payment.canVoid && !tender.voidedAt && live.length > 1 && voiding !== tender.id &&
          <button type="button" className="pu-link danger" onClick={() => onVoiding(tender.id)}
            aria-label={'Anular solo ' + paymentMethodLabels[tender.method].toLowerCase() + ' de ' + moneyText(currency, tender.amount)}>Anular</button>}
        {voiding === tender.id && payment.kind === 'supplier' && <VoidBox label="Anular solo este medio" hint="Los demás medios y el descuento siguen en pie. Las compras que cubría vuelven a deber ese importe."
          onCancel={() => onVoiding('')} onVoid={async (reason) => onChanged(await api.voidSupplierAccountPayment(account.supplierId, payment.id, { storeId, tenderId: tender.id, reason }), 'Medio de pago anulado.')} />}
      </li>)}
      {credit && <li><span className="pu-pay-icon" aria-hidden="true">✓</span><div><b>Saldo a favor usado</b></div><span className="pu-pay-amount">{moneyText(currency, payment.creditUsed)}</span></li>}
      {discount && <li><span className="pu-pay-icon" data-method="other" aria-hidden="true">%</span><div><b>Descuento{payment.discountReason ? ' · ' + payment.discountReason : ''}</b></div><span className="pu-pay-amount">{moneyText(currency, payment.discount)}</span></li>}
    </ul>
    {payment.orders.length > 1 && <details><summary>Qué compras cubrió</summary>
      <ul className="pu-sum">{payment.orders.map((order) => <li key={order.orderId}><span>{orderCode(order.number)} · {order.storeName}</span>
        <b>{moneyText(currency, order.amount)}{minorUnits(order.discount) > 0n ? ' + ' + moneyText(currency, order.discount) + ' de descuento' : ''}</b></li>)}</ul></details>}
    {payment.voidedAt && <small className="pu-pay-void">Motivo: {payment.voidReason}</small>}
    {voiding === payment.id && <VoidBox label="Anular el pago completo" hint="Las compras que cubría vuelven a deber ese importe. El pago queda en el historial."
      onCancel={() => onVoiding('')} onVoid={async (reason) => {
        if (payment.kind === 'supplier') return onChanged(await api.voidSupplierAccountPayment(account.supplierId, payment.id, { storeId, reason }), 'Pago anulado.');
        await api.voidSupplierPayment(payment.orders[0].orderId, payment.id, payment.storeId, reason);
        onChanged(await api.supplierAccount(storeId, account.supplierId), 'Pago anulado.');
      }} />}
  </li>;
}

function VoidBox({ label, hint, onVoid, onCancel }: { label: string; hint: string; onVoid: (reason: string) => Promise<void>; onCancel: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  async function submit() {
    if (busy) return;
    if (!reason.trim()) { setError('Contanos por qué se anula, por ejemplo «cheque rechazado».'); return; }
    setBusy(true);
    setError('');
    try {
      await onVoid(reason.trim());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message.charAt(0).toUpperCase() + cause.message.slice(1) + '.' : 'No pudimos anular el pago.');
      setBusy(false);
    }
  }
  return <div className="pu-pay-voidform" role="group" aria-label={label}>
    <label className="pu-label">{label}: motivo
      <input ref={input} value={reason} maxLength={300} disabled={busy} placeholder="Ej. cheque rechazado"
        onChange={(event) => { setReason(event.target.value); setError(''); }}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void submit(); } if (event.key === 'Escape') onCancel(); }} />
    </label>
    {error && <p className="pu-alert" role="alert">{error}</p>}
    <p className="pu-hint">{hint}</p>
    <div className="pu-pay-actions">
      <button type="button" className="pu-btn" disabled={busy} onClick={onCancel}>Volver</button>
      <button type="button" className="pu-btn danger" disabled={busy} onClick={() => void submit()}>{busy ? 'Anulando…' : 'Anular'}</button>
    </div>
  </div>;
}
