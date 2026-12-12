import { useEffect, useId, useRef, useState } from 'react';
import { api, type CashRegisters, type ReturnHistory, type SaleHistoryPage, type SaleSummary, type SaleTicket, type Seller, type StockLocation } from '../../shared/api/client';
import { decimalText, minorUnits } from '../../shared/lib/decimal';
import { formatAmount } from '../catalog/quickProduct';
import { FilterBar, FilterClear, FilterDates, FilterRow, FilterSearch, FilterSelect } from '../../shared/ui/FilterBar';
import '../purchases/purchases.css';
import { methodLabels, ReturnOperation } from './ReturnOperation';
import { beforeAdjustment } from './cartMath';
import './sales-history.css';

const pageSize = 25;
const show = (currency: string, amount: string | bigint) => currency + ' ' + formatAmount(typeof amount === 'string' ? amount : decimalText(amount));

export function SalesHistory({ active, storeId, timezone, revision, ticketBusy, locations, registers, disabled, onTicket, onReturnPending, onReturned }: {
  active: boolean; storeId: string; timezone: string; revision: number; ticketBusy: boolean; locations: StockLocation[]; registers: CashRegisters; disabled: boolean;
  onTicket: (id: string, opener: HTMLButtonElement) => void; onReturnPending: (locked: boolean) => void; onReturned: () => void;
}) {
  const uid = useId();
  const [operation, setOperation] = useState<SaleSummary | null>(null);
  const [expanded, setExpanded] = useState('');
  const [retry, setRetry] = useState(0);
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState({ query: '', fromDate: '', toDate: '', sellerId: '' });
  const [sellers, setSellers] = useState<Seller[]>([]);
  useEffect(() => {
    if (active) void api.sellers().then((list) => setSellers(list.items)).catch(() => undefined);
  }, [active]);
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<{ key: string; page?: SaleHistoryPage; error?: string } | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const key = JSON.stringify([storeId, filters, offset, revision, retry]);
  const current = result?.key === key ? result : null;
  const dates = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: timezone });

  useEffect(() => {
    const handle = window.setTimeout(() => { setFilters((value) => ({ ...value, query: search.trim() })); setOffset(0); }, 300);
    return () => window.clearTimeout(handle);
  }, [search]);
  useEffect(() => {
    if (!active) return;
    let currentRequest = true;
    // A short number is a sale number; anything else (customer, product, SKU or barcode) is a text search.
    const number = /^\d{1,9}$/.test(filters.query) ? filters.query : '';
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
  return <section className="pu sales-history" aria-labelledby={uid}>
    <header className="pu-head">
      <div><h2 id={uid} ref={listHeading} tabIndex={-1}>Ventas, cambios y devoluciones</h2><p>Buscá una venta para reimprimir el ticket o registrar un cambio o devolución.</p></div>
    </header>
    <div className="pu-card">
      <FilterBar label="Filtros de ventas">
        <FilterSearch label="Buscar venta" value={search} onChange={setSearch} placeholder="Buscá por N.º de venta, cliente, producto, SKU o código de barras" />
        <FilterRow>
          <FilterDates fromDate={filters.fromDate} toDate={filters.toDate} onChange={(range) => { setFilters({ ...filters, ...range }); setOffset(0); }} />
          {sellers.length > 0 && <FilterSelect label="Vendedor" value={filters.sellerId} onChange={(value) => { setFilters({ ...filters, sellerId: value }); setOffset(0); }}>
            <option value="">Todos</option>
            {sellers.map((seller) => <option key={seller.id} value={seller.id}>{seller.name}{seller.status === 'inactive' ? ' (inactivo)' : ''}</option>)}
          </FilterSelect>}
          {filtered && <FilterClear onClear={() => { setSearch(''); setFilters({ ...filters, query: '', fromDate: '', toDate: '', sellerId: '' }); setOffset(0); }} />}
        </FilterRow>
      </FilterBar>
      {active && !current && <p className="pu-status" role="status">Consultando ventas…</p>}
      {current?.error && <div className="pu-panelbody"><p className="pu-alert" role="alert">{current.error}</p>
        <button type="button" className="pu-btn" onClick={() => setRetry((value) => value + 1)}>Reintentar</button></div>}
      {page && (page.items.length === 0 ? <div className="pu-empty"><h3>{filtered ? 'No hay ventas con esos datos' : 'Todavía no hay ventas'}</h3>
        <p>{filtered ? 'Probá con el número del ticket, el nombre del cliente o escaneá la etiqueta del producto.' : 'Las ventas confirmadas aparecen acá.'}</p></div>
        : <ul className="pu-rows">{page.items.map((sale) => <li key={sale.id} className={'pu-row sale-row' + (expanded === sale.id ? ' open' : '')}>
          <div><b>V-{sale.number} · {show(sale.currency, sale.total)}</b>
            <small>{dates.format(new Date(sale.createdAt))}{sale.units ? ' · ' + sale.units + ' u.' : ''}{sale.products ? ' · ' + sale.products : ''}</small>
            {sale.seller && <small className="sale-seller">Vendedor: <strong>{sale.seller}</strong></small>}</div>
          <span>{sale.customer ? <span className="pu-pill warning">{sale.onCredit ? 'Fiado · ' : ''}{sale.customer}</span> : <span className="pu-pill muted">Consumidor final</span>}</span>
          <span>{sale.returns ? <span className="pu-pill sale-returns-pill">⇄ {sale.returns === 1 ? '1 cambio o devolución' : sale.returns + ' cambios o devoluciones'}</span>
            : <small>Sin cambios</small>}</span>
          <div className="pu-row-actions">
            <button type="button" className="pu-btn" aria-expanded={expanded === sale.id} aria-controls={'detalle-' + sale.id}
              onClick={() => setExpanded((value) => value === sale.id ? '' : sale.id)}>{expanded === sale.id ? 'Cerrar detalle' : 'Ver detalle'}</button>
            <button type="button" className="pu-btn" disabled={ticketBusy} aria-label={'Reimprimir ticket ' + sale.number} onClick={(event) => onTicket(sale.id, event.currentTarget)}>🖨 Ticket</button>
            <button type="button" className="pu-btn" disabled={disabled} aria-label={'Cambio o devolución de la venta ' + sale.number} onClick={() => setOperation(sale)}>⇄ Cambio o devolución</button>
          </div>
          {expanded === sale.id && <SaleDetail id={'detalle-' + sale.id} sale={sale} storeId={storeId} timezone={timezone} />}
        </li>)}</ul>)}
      {page && (offset > 0 || page.hasMore) && <nav className="pu-pager" aria-label="Páginas del historial de ventas">
        <button type="button" className="pu-btn" disabled={offset === 0} onClick={() => setOffset(offset - pageSize)}>← Anterior</button>
        <span>Página {offset / pageSize + 1}</span>
        <button type="button" className="pu-btn" disabled={!page.hasMore} onClick={() => setOffset(offset + pageSize)}>Siguiente →</button>
      </nav>}
    </div>
  </section>;
}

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
        <h4>Venta V-{detail.number} <small>{dates.format(new Date(detail.createdAt))}</small></h4>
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
              {item.refund?.payments.map((payment) => <li key={'r' + payment.method}><div>Se le devolvió · {methodLabels[payment.method]}</div>
                <span>{show(currency, payment.amount)}</span></li>)}
            </ul>
          </article>)}
        </>}
      </section>
    </div>
  </div>;
}
