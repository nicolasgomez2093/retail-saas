import { currencyLabel } from './priceDisplay';
import { useEffect, useId, useRef, useState } from 'react';
import { api, type Customer, type Sale, type CashRegisters, type ReturnHistory, type SaleHistoryPage, type SaleSummary, type SaleTicket, type Seller, type StockLocation } from '../../shared/api/client';
import { decimalText, minorUnits } from '../../shared/lib/decimal';
import { formatAmount } from '../catalog/quickProduct';
import { FilterBar, FilterClear, FilterDates, FilterRow, FilterSearch, FilterSelect } from '../../shared/ui/FilterBar';
import '../purchases/purchases.css';
import { methodLabels, ReturnOperation } from './ReturnOperation';
import { beforeAdjustment } from './cartMath';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { CustomerPicker } from './CustomerPicker';
import './sales-history.css';

const pageSize = 25;
const show = (currency: string, amount: string | bigint) => currencyLabel(currency) + ' ' + formatAmount(typeof amount === 'string' ? amount : decimalText(amount));

export function SalesHistory({ active, storeId, timezone, revision, ticketBusy, locations, registers, disabled, linked, onTicket, onReturnPending, onReturned, onEdit }: {
  active: boolean; storeId: string; timezone: string; revision: number; ticketBusy: boolean; locations: StockLocation[]; registers: CashRegisters; disabled: boolean;
  /** A sale number another screen asked to see (Caja: «Ver venta»). */
  linked: { number: string } | null;
  onTicket: (id: string, opener: HTMLButtonElement) => void; onReturnPending: (locked: boolean) => void; onReturned: () => void; onEdit: (sale: Sale) => void;
}) {
  const uid = useId();
  const [operation, setOperation] = useState<SaleSummary | null>(null);
  const [expanded, setExpanded] = useState('');
  const [retry, setRetry] = useState(0);
  const [voided, setVoided] = useState('');
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState({ query: '', fromDate: '', toDate: '', sellerId: '' });
  const [sellers, setSellers] = useState<Seller[]>([]);
  useEffect(() => {
    if (active) void api.sellers().then((list) => setSellers(list.items)).catch(() => undefined);
  }, [active]);
  const [offset, setOffset] = useState(0);
  const [shownLink, setShownLink] = useState<{ number: string } | null>(null);
  if (linked && linked !== shownLink) {
    setShownLink(linked);
    setOperation(null);
    setExpanded('');
    setSearch(linked.number);
    setFilters({ query: linked.number, fromDate: '', toDate: '', sellerId: '' });
    setOffset(0);
  }
  const [result, setResult] = useState<{ key: string; page?: SaleHistoryPage; error?: string } | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const key = JSON.stringify([storeId, filters, offset, revision, retry]);
  const current = result?.key === key ? result : null;

  useEffect(() => {
    const handle = window.setTimeout(() => { setFilters((value) => ({ ...value, query: search.trim() })); setOffset(0); }, 300);
    return () => window.clearTimeout(handle);
  }, [search]);
  useEffect(() => {
    if (!active) return;
    let currentRequest = true;
    // A short number is a sale number; anything else (customer, product, SKU or barcode) is a text search.
    // A leading zero is a garment code (000805), not a sale number.
    const number = /^[1-9]\d{0,8}$/.test(filters.query) ? filters.query : '';
    void api.saleHistory(storeId, number, offset, pageSize, { query: number ? '' : filters.query, fromDate: filters.fromDate, toDate: filters.toDate, sellerId: filters.sellerId }).then((page) => {
      if (currentRequest) setResult({ key, page });
    }).catch((cause: unknown) => {
      if (currentRequest) setResult({ key, error: cause instanceof Error ? cause.message : 'No pudimos cargar las ventas.' });
    });
    return () => { currentRequest = false; };
  }, [active, storeId, filters, offset, key]);

  if (operation) return <ReturnOperation key={operation.id} sale={operation} storeId={storeId} registers={registers} locations={locations} timezone={timezone} onPending={onReturnPending}
    onClose={() => { setOperation(null); setRetry((value) => value + 1); requestAnimationFrame(() => listHeading.current?.focus()); }} onDone={onReturned} />;

  const page = current?.page;
  const filtered = Boolean(filters.query || filters.fromDate || filters.toDate || filters.sellerId);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const onlyToday = filters.fromDate === today && filters.toDate === today;
  const hours = new Intl.DateTimeFormat('es-AR', { timeZone: timezone, hour: '2-digit', minute: '2-digit' });
  const days = new Intl.DateTimeFormat('es-AR', { timeZone: timezone, day: 'numeric', month: 'short' });
  const selected = page?.items.find((sale) => sale.id === expanded) ?? page?.items[0];
  const methods = (sale: SaleSummary) => sale.onCredit ? 'Fiado' : (sale.payments ?? []).map((method) => methodLabels[method]).join(' + ');
  return <section className="vh" aria-labelledby={uid}>
    <h2 id={uid} ref={listHeading} tabIndex={-1} className="cash-sr-only">Ventas hechas</h2>
    <FilterBar label="Filtros de ventas">
      <FilterSearch label="Buscar venta" value={search} onChange={setSearch} placeholder="N.º de venta, cliente, prenda o código" />
      <FilterRow>
        <div className="vh-chips" role="group" aria-label="Qué días">
          <button type="button" aria-pressed={onlyToday} onClick={() => { setFilters({ ...filters, fromDate: today, toDate: today }); setOffset(0); }}>Hoy</button>
          <button type="button" aria-pressed={!filters.fromDate && !filters.toDate} onClick={() => { setFilters({ ...filters, fromDate: '', toDate: '' }); setOffset(0); }}>Todas</button>
        </div>
        <FilterDates fromDate={filters.fromDate} toDate={filters.toDate} onChange={(range) => { setFilters({ ...filters, ...range }); setOffset(0); }} />
        {sellers.length > 0 && <FilterSelect label="Vendió" value={filters.sellerId} onChange={(value) => { setFilters({ ...filters, sellerId: value }); setOffset(0); }}>
          <option value="">Todos</option>
          {sellers.map((seller) => <option key={seller.id} value={seller.id}>{seller.name}{seller.status === 'inactive' ? ' (inactivo)' : ''}</option>)}
        </FilterSelect>}
        {filtered && <FilterClear onClear={() => { setSearch(''); setFilters({ ...filters, query: '', fromDate: '', toDate: '', sellerId: '' }); setOffset(0); }} />}
      </FilterRow>
    </FilterBar>
    {voided && <p className="pu-feedback success vh-voided" role="status">Anulaste la venta N.º {voided}: volvió el stock y salió de la caja, los reportes y las comisiones.
      <button type="button" className="sale-link" onClick={() => setVoided('')}>Cerrar</button></p>}
    {active && !current && <p className="pu-status" role="status">Buscando ventas…</p>}
    {current?.error && <div className="vh-empty"><p className="pu-alert" role="alert">{current.error}</p>
      <button type="button" className="pu-btn" onClick={() => setRetry((value) => value + 1)}>Probar de nuevo</button></div>}
    {page && (page.items.length === 0 ? <div className="vh-empty"><h3>{filtered ? 'No hay ventas con esos datos' : 'Todavía no hay ventas'}</h3>
      <p>{filtered ? 'Probá con el número del ticket, el nombre del cliente o pasá la etiqueta por el lector.' : 'Las ventas que cobres aparecen acá.'}</p></div>
      : <div className="vh-cols">
        <div className="vh-list">
          <table className="vh-table">
            <thead><tr><th scope="col">Hora</th><th scope="col">Qué se llevó</th><th scope="col">Vendió</th><th scope="col" className="num">Total</th></tr></thead>
            <tbody>{page.items.map((sale) => {
              const at = new Date(sale.createdAt);
              const isToday = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at) === today;
              return <tr key={sale.id} aria-current={selected?.id === sale.id || undefined} onClick={() => setExpanded(sale.id)}>
                <td><button type="button" className="vh-pick" onClick={(event) => { event.stopPropagation(); setExpanded(sale.id);
                  if (window.matchMedia('(max-width: 900px)').matches) requestAnimationFrame(() => document.getElementById(uid + '-side')?.scrollIntoView({ behavior: 'smooth' })); }}>
                  <b>{isToday ? hours.format(at) : days.format(at)}</b><small>N.º {sale.number}</small></button></td>
                <td>{sale.products || plural(sale.units ?? 0)}{sale.customer && <small className="vh-customer">{sale.onCredit ? 'Fiado a ' : ''}{sale.customer}</small>}
                  {sale.exchanged && <small className="vh-customer">En un cambio se llevó: {sale.exchanged}</small>}
                  {!!sale.returns && <small className="vh-returns">{sale.returns === 1 ? 'Tuvo un cambio o devolución' : 'Tuvo ' + sale.returns + ' cambios o devoluciones'}</small>}</td>
                <td>{sale.seller ?? '—'}</td>
                <td className="num"><b>{show(sale.currency, sale.total)}</b><small>{methods(sale)}</small></td>
              </tr>;
            })}</tbody>
          </table>
          {(offset > 0 || page.hasMore) && <nav className="vh-pager" aria-label="Páginas de ventas">
            <button type="button" className="pu-btn" disabled={offset === 0} onClick={() => setOffset(offset - pageSize)}>← Más nuevas</button>
            <button type="button" className="pu-btn" disabled={!page.hasMore} onClick={() => setOffset(offset + pageSize)}>Más viejas →</button>
          </nav>}
        </div>
        {selected && <aside className="vh-side" id={uid + '-side'} aria-label={'Venta N.º ' + selected.number}>
          <SaleDetail key={selected.id} id={'detalle-' + selected.id} sale={selected} storeId={storeId} timezone={timezone} />
          <button type="button" className="vh-primary" disabled={disabled} onClick={() => setOperation(selected)}>Cambio o devolución</button>
          <button type="button" className="vh-secondary" disabled={ticketBusy} onClick={(event) => onTicket(selected.id, event.currentTarget)}>Imprimir ticket</button>
          <OwnerActions key={'dueno-' + selected.id} sale={selected} storeId={storeId} sellers={sellers} disabled={disabled} onEdit={onEdit}
            onChanged={() => setRetry((value) => value + 1)} onVoided={(number) => {
            setExpanded(''); setVoided(number); setRetry((value) => value + 1); onReturned(); requestAnimationFrame(() => listHeading.current?.focus()); }} />
        </aside>}
      </div>)}
  </section>;
}

/** What only the owner can do on a sale: change who sold it and void it. Both ask "¿Estás seguro?" first. */
function OwnerActions({ sale, storeId, sellers, disabled, onChanged, onVoided, onEdit }: {
  sale: SaleSummary; storeId: string; sellers: Seller[]; disabled: boolean; onChanged: () => void; onVoided: (number: string) => void; onEdit: (sale: Sale) => void;
}) {
  const [rights, setRights] = useState({ canVoid: false, canEdit: false });
  const [detail, setDetail] = useState<Sale | null>(null);
  const [confirm, setConfirm] = useState<'' | 'void' | 'seller' | 'customer'>('');
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [finalConsumer, setFinalConsumer] = useState(false);
  const [reason, setReason] = useState('');
  const [sellerId, setSellerId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    void api.sale(storeId, sale.id).then((value) => { if (current) { setDetail(value); setRights({ canVoid: Boolean(value.canVoid), canEdit: Boolean(value.canEdit) }); } }).catch(() => undefined);
    return () => { current = false; };
  }, [storeId, sale.id]);
  const active = sellers.filter((seller) => seller.status !== 'inactive');
  const chosen = active.find((seller) => seller.id === sellerId);
  if (!rights.canVoid && !rights.canEdit) return null;
  const close = () => { setConfirm(''); setError(''); setBusy(false); setReason(''); setSellerId(''); setCustomer(null); setFinalConsumer(false); };
  async function run(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); close(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'No pudimos hacerlo.'); setBusy(false); }
  }
  return <div className="vh-owner">
    {rights.canEdit && active.length > 0 && <label className="vh-owner-seller">{sale.seller ? 'Cambiar quién vendió' : 'Asignar vendedor'}
      <select value="" disabled={disabled} onChange={(event) => { if (event.target.value) { setSellerId(event.target.value); setConfirm('seller'); } }}>
        <option value="">{sale.seller ? 'Vendió ' + sale.seller + ' · elegí otro' : 'Sin vendedor · elegí uno'}</option>
        {active.filter((seller) => seller.name !== sale.seller).map((seller) => <option key={seller.id} value={seller.id}>{seller.name}</option>)}
      </select></label>}
    {/* The customer does not move money: it can be fixed also after the cash session closed. */}
    {rights.canEdit && <button type="button" className="vh-secondary" disabled={disabled} onClick={() => setConfirm('customer')}>
      {sale.customer ? 'Cambiar cliente' : 'Asignar cliente'}</button>}
    {/* Correct it in the cart: only while its cash session is open, as voiding. */}
    {rights.canVoid && rights.canEdit && detail && !sale.returns && <button type="button" className="vh-secondary" disabled={disabled} onClick={() => onEdit(detail)}>Editar venta</button>}
    {rights.canVoid && <button type="button" className="vh-void-open sale-link danger" disabled={disabled} onClick={() => setConfirm('void')}>Anular venta</button>}
    <ConfirmDialog open={confirm === 'seller'} title={'¿Estás seguro de cambiar el vendedor de la venta N.º ' + sale.number + '?'}
      confirmLabel={'Sí, la vendió ' + (chosen?.name ?? '')} busy={busy} error={error} onCancel={close}
      onConfirm={() => void run(async () => { await api.changeSaleSeller(storeId, sale.id, sellerId); onChanged(); })}>
      <p>{sale.seller ? <>Pasa de <b>{sale.seller}</b> a <b>{chosen?.name}</b>.</> : <>La venta no tenía vendedor; queda a nombre de <b>{chosen?.name}</b>.</>} La comisión
        de esta venta se calcula para quien elijas. Queda registrado quién hizo el cambio.</p>
    </ConfirmDialog>
    <ConfirmDialog open={confirm === 'customer'} title={'Cliente de la venta N.º ' + sale.number}
      confirmLabel={finalConsumer ? 'Sí, dejarla sin cliente' : customer ? 'Sí, es de ' + customer.name : 'Elegí un cliente'}
      busy={busy} error={error} disabled={!customer && !finalConsumer} onCancel={close}
      onConfirm={() => void run(async () => { await api.changeSaleCustomer(storeId, sale.id, finalConsumer ? '' : customer!.id); onChanged(); })}>
      <p>Ahora: <b>{sale.customer || 'Consumidor final'}</b>.{sale.onCredit && ' Si tiene fiado, la deuda pasa al cliente nuevo.'} No cambia la caja. Queda registrado quién hizo el cambio.</p>
      {!finalConsumer && <CustomerPicker storeId={storeId} disabled={busy} selection={customer} label="Cliente" onSelect={(selected) => setCustomer(selected)} />}
      {sale.customer && !sale.onCredit && <label className="vh-final-consumer"><input type="checkbox" checked={finalConsumer} disabled={busy}
        onChange={(event) => { setFinalConsumer(event.target.checked); setCustomer(null); }} /> Dejarla como consumidor final</label>}
    </ConfirmDialog>
    <ConfirmDialog open={confirm === 'void'} danger title={'¿Estás seguro de anular la venta N.º ' + sale.number + '?'} confirmLabel="Sí, anular venta"
      busy={busy} error={error} disabled={reason.trim().length < 3} onCancel={close}
      onConfirm={() => void run(async () => { const done = await api.voidSale(storeId, sale.id, reason.trim()); onVoided(done.number); })}>
      <p>Se borra del historial, las prendas vuelven al stock y el cobro sale de la caja, los reportes y las comisiones. <b>No se puede deshacer.</b></p>
      <label>Motivo <input value={reason} maxLength={200} placeholder="Ej.: era una prueba, se cargó mal" disabled={busy} onChange={(event) => setReason(event.target.value)} /></label>
    </ConfirmDialog>
  </div>;
}

const plural = (units: number) => units + (units === 1 ? ' prenda' : ' prendas');

/** A sale as it was charged, with every exchange and return made on it (immutable records). */
function SaleDetail({ id, sale, storeId, timezone }: { id: string; sale: SaleSummary; storeId: string; timezone: string }) {
  const [data, setData] = useState<{ ticket: SaleTicket; returns: ReturnHistory | null } | { error: string } | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.all([api.saleTicket(storeId, sale.id), sale.returns ? api.saleReturns(storeId, sale.id, 0) : Promise.resolve(null)])
      .then(([ticket, returns]) => { if (active) setData({ ticket, returns }); })
      .catch((cause: unknown) => { if (active) setData({ error: cause instanceof Error ? cause.message : 'No pudimos cargar el detalle.' }); });
    return () => { active = false; };
  }, [storeId, sale.id, sale.returns]);
  const dates = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: timezone });
  if (!data) return <div id={id} className="sale-detail"><p className="pu-hint" role="status">Consultando el detalle…</p></div>;
  if ('error' in data) return <div id={id} className="sale-detail"><p className="pu-alert" role="alert">{data.error}</p></div>;
  const detail = data.ticket.sale;
  const currency = detail.currency;
  const percent = detail.adjustmentPercent ?? 0;
  const before = percent ? beforeAdjustment(detail) : null;
  const adjustment = before ? minorUnits(detail.total) - before.subtotal : 0n;
  const returns = data.returns;
  return <div id={id} className="sale-detail" role="region" aria-label={'Detalle de la venta ' + sale.number}>
    <div className="sale-detail-grid">
      <section aria-label="Venta">
        <h4>Venta N.º {detail.number} <small>{dates.format(new Date(detail.createdAt))}</small></h4>
        {(detail.customer || detail.credit) && <p className="sale-detail-customer">👤 {detail.customer?.name ?? detail.credit?.customerName}
          {detail.customer?.document && <small> · DNI {detail.customer.document}</small>}</p>}
        <ul className="sale-detail-lines">{detail.items.map((line, index) => <li key={line.variantId}>
          <div><b>{line.quantity} × {line.product}</b><small>{[line.size, line.color, line.sku].filter(Boolean).join(' · ')}
            {!!line.discountPercent && ' · −' + line.discountPercent + ' %'}</small></div>
          <span>{show(currency, before ? before.units[index] * BigInt(line.quantity) : line.subtotal)}</span>
        </li>)}</ul>
        <dl className="sale-detail-totals">
          {before && <><dt>Subtotal</dt><dd>{show(currency, before.subtotal)}</dd>
            <dt>{percent < 0 ? 'Descuento' : 'Recargo'} general {Math.abs(percent)} %</dt><dd>{adjustment < 0n ? '− ' : '+ '}{show(currency, adjustment < 0n ? -adjustment : adjustment)}</dd></>}
          <dt>Total</dt><dd><b>{show(currency, detail.total)}</b></dd>
          {detail.deposit && <><dt>Seña ({methodLabels[detail.deposit.method]})</dt><dd>{show(currency, detail.deposit.amount)}</dd></>}
          {detail.payments.map((payment) => <span key={payment.method} className="contents"><dt>{methodLabels[payment.method]}</dt><dd>{show(currency, payment.amount)}</dd></span>)}
          {detail.credit && <><dt>Fiado</dt><dd>{show(currency, detail.credit.originalAmount)}</dd></>}
        </dl>
      </section>
      <section aria-label="Cambios y devoluciones">
        <h4>Cambios y devoluciones</h4>
        {!returns || returns.returns.length === 0 ? <p className="pu-hint">Esta venta no tuvo cambios ni devoluciones.</p> : <>
          {returns.outstandingDebt != null && <p className="pu-hint">Saldo del fiado de la venta: {show(currency, returns.outstandingDebt)}</p>}
          {returns.returns.map((item) => <article key={item.id} className="sale-operation">
            <header><b>{item.exchange ? 'Cambio' : 'Devolución'} D-{item.id.slice(0, 8).toUpperCase()}</b>
              <small>{dates.format(new Date(item.createdAt))} · {item.reason}</small></header>
            <ul>
              {item.items.map((line) => <li key={line.variantId + line.locationId} className="back"><div>↩ Vuelve {line.quantity} × {line.product}
                <small>{line.sku} · {line.disposition === 'sellable' ? 'apto para la venta' : 'a revisión'} · {line.locationName}</small></div>
                <span>{show(currency, minorUnits(line.unitPrice) * BigInt(line.quantity))}</span></li>)}
              {item.exchange?.items.map((line) => <li key={line.variantId} className="out"><div>↪ Se lleva {line.quantity} × {line.product}
                <small>{[line.size, line.color].filter(Boolean).join(' · ')}</small></div><span>{show(currency, line.subtotal)}</span></li>)}
              {item.exchange?.charge?.payments.map((payment) => <li key={'c' + payment.method}><div>Pagó la diferencia · {methodLabels[payment.method]}</div>
                <span>{show(currency, payment.amount)}</span></li>)}
              {item.exchange?.credit && <li><div>Quedó a cuenta · {item.exchange.credit.customerName}</div><span>{show(currency, item.exchange.credit.amount)}</span></li>}
              {item.debtCredits?.map((credit) => <li key={credit.id}><div>Se descontó del fiado<small>saldo {show(currency, credit.balanceAfter)}</small></div>
                <span>{show(currency, credit.amount)}</span></li>)}
              {item.refund?.payments.map((payment) => <li key={'r' + payment.method}><div>{payment.method === 'store_credit' ? 'Quedó a favor de ' + (item.refund?.creditCustomer || 'el cliente') : 'Se le devolvió · ' + methodLabels[payment.method]}</div>
                <span>{show(currency, payment.amount)}</span></li>)}
            </ul>
          </article>)}
        </>}
      </section>
    </div>
  </div>;
}
