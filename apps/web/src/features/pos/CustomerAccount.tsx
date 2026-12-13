import { useEffect, useState } from 'react';
import { api, type CashRegisters, type Customer, type ReceivablePage, type ReceivableStatus, type SaleHistoryPage } from '../../shared/api/client';
import { currencyLabel, posPrice } from './priceDisplay';
import { ReceivableCollections } from './ReceivableCollections';
import './customer-account.css';

type Props = {
  customer: Customer; storeId: string; registers: CashRegisters; revision: number; disabled: boolean; ticketBusy: boolean;
  onTicket: (id: string, opener: HTMLButtonElement) => void; onPending: (locked: boolean) => void; onCollected: () => void;
  /** Inside the customer card the debt is already shown above: skip the summary cards. */
  compact?: boolean;
};

/** Everything about one customer in one place: what they owe, each fiado with its payments, and what they bought. */
export function CustomerAccount({ customer, storeId, registers, revision, disabled, ticketBusy, onTicket, onPending, onCollected, compact }: Props) {
  const [status, setStatus] = useState<ReceivableStatus>('pending');
  const [reload, setReload] = useState(0);
  const [debts, setDebts] = useState<{ key: string; page?: ReceivablePage; error?: string } | null>(null);
  const [sales, setSales] = useState<{ key: string; page?: SaleHistoryPage; error?: string } | null>(null);
  const [open, setOpen] = useState('');
  const [locked, setLocked] = useState(false);
  const debtKey = JSON.stringify([customer.id, storeId, status, reload, revision]);
  const salesKey = JSON.stringify([customer.id, storeId, reload, revision]);

  useEffect(() => {
    let current = true;
    void api.receivables(storeId, { status, query: '', customerId: customer.id }, 0)
      .then((page) => { if (current) setDebts({ key: debtKey, page }); })
      .catch((cause: unknown) => { if (current) setDebts({ key: debtKey, error: cause instanceof Error ? cause.message : 'No pudimos leer los fiados.' }); });
    return () => { current = false; };
  }, [debtKey, customer.id, storeId, status]);

  useEffect(() => {
    let current = true;
    void api.saleHistory(storeId, '', 0, 10, { query: '', fromDate: '', toDate: '', customerId: customer.id })
      .then((page) => { if (current) setSales({ key: salesKey, page }); })
      .catch((cause: unknown) => { if (current) setSales({ key: salesKey, error: cause instanceof Error ? cause.message : 'No pudimos leer las compras.' }); });
    return () => { current = false; };
  }, [salesKey, customer.id, storeId]);

  const currentDebts = debts?.key === debtKey ? debts : null;
  const currentSales = sales?.key === salesKey ? sales : null;
  const summary = currentDebts?.page?.summary ?? [];
  const owes = summary.filter((entry) => Number(entry.outstanding) > 0);
  const dates = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeZone: registers.timezone });
  const lastSale = currentSales?.page?.items[0];

  return <div className="customer-account">
    {!compact && <dl className="customer-account-cards">
      <div className={owes.length ? 'owes' : ''}><dt>Debe</dt>
        <dd>{!currentDebts ? '…' : owes.length ? owes.map((entry) => currencyLabel(entry.currency) + ' ' + posPrice(entry.outstanding)).join(' · ') : 'Nada'}</dd></div>
      <div><dt>Fiados pendientes</dt><dd>{!currentDebts ? '…' : summary.reduce((total, entry) => total + entry.pendingCount, 0)}</dd></div>
      <div><dt>Última compra</dt><dd>{!currentSales ? '…' : lastSale ? dates.format(new Date(lastSale.createdAt)) : 'Sin compras'}</dd></div>
    </dl>}

    <section className="customer-account-section" aria-label={'Fiados de ' + customer.name}>
      <header>
        <h4>{compact ? 'Cada fiado y sus pagos' : 'Fiados y abonos'}</h4>
        <div className="customer-account-filter" role="group" aria-label="Qué fiados ver">
          {([['pending', 'Pendientes'], ['settled', 'Saldados']] as const).map(([value, label]) =>
            <button key={value} type="button" aria-pressed={status === value} disabled={locked}
              onClick={() => { setStatus(value); setOpen(''); }}>{label}</button>)}
        </div>
      </header>
      {!currentDebts && <p className="customers-muted" role="status">Consultando…</p>}
      {currentDebts?.error && <p role="alert">{currentDebts.error}</p>}
      {currentDebts?.page && (currentDebts.page.items.length === 0
        ? <p className="customers-muted">{status === 'pending' ? (compact ? 'No hay fiados sin pagar.' : 'No debe nada.') : 'Todavía no saldó ningún fiado.'}</p>
        : <ul className="customer-account-list">{currentDebts.page.items.map((item) => <li key={item.id} className={open === item.id ? 'open' : ''}>
          <div className="customer-account-row">
            <div><b>Venta N.º {item.saleNumber}{item.fromExchange && <span className="receivable-origin"> · por cambio</span>}</b>
              <small>{dates.format(new Date(item.createdAt))} · fiado {currencyLabel(item.currency)} {posPrice(item.originalAmount)}</small></div>
            <strong>{Number(item.outstandingAmount) > 0 ? 'Debe ' + currencyLabel(item.currency) + ' ' + posPrice(item.outstandingAmount) : 'Saldado'}</strong>
            <div className="customer-account-actions">
              <button type="button" className="button-secondary" disabled={ticketBusy} onClick={(event) => onTicket(item.saleId, event.currentTarget)}
                aria-label={'Ticket de la venta ' + item.saleNumber}>Ticket</button>
              <button type="button" aria-expanded={open === item.id} disabled={locked && open !== item.id}
                onClick={() => setOpen((value) => value === item.id ? '' : item.id)}>
                {open === item.id ? 'Cerrar' : compact ? 'Ver pagos' : Number(item.outstandingAmount) > 0 ? 'Abonos y cobrar' : 'Ver abonos'}</button>
            </div>
          </div>
          {open === item.id && <ReceivableCollections key={item.id} readOnly={compact} item={item} storeId={storeId} registers={registers} revision={revision}
            disabled={disabled} onCollected={() => { setReload((value) => value + 1); onCollected(); }}
            onPending={(pending) => { setLocked(pending); onPending(pending); }} />}
        </li>)}</ul>)}
    </section>

    <section className="customer-account-section" aria-label={'Compras de ' + customer.name}>
      <header><h4>Compras</h4></header>
      {!currentSales && <p className="customers-muted" role="status">Consultando…</p>}
      {currentSales?.error && <p role="alert">{currentSales.error}</p>}
      {currentSales?.page && (currentSales.page.items.length === 0 ? <p className="customers-muted">Todavía no tiene compras a su nombre.</p>
        : <ul className="customer-account-list">{currentSales.page.items.map((sale) => <li key={sale.id}>
          <div className="customer-account-row">
            <div><b>Venta N.º {sale.number}{sale.onCredit ? <span className="receivable-origin"> · fiado</span> : null}</b>
              <small>{dates.format(new Date(sale.createdAt))}{sale.products ? ' · ' + sale.products : ''}{sale.returns ? ' · ⇄ ' + sale.returns : ''}</small></div>
            <strong>{currencyLabel(sale.currency)} {posPrice(sale.total)}</strong>
            <div className="customer-account-actions">
              <button type="button" className="button-secondary" disabled={ticketBusy} onClick={(event) => onTicket(sale.id, event.currentTarget)}
                aria-label={'Ticket de la venta ' + sale.number}>Ticket</button>
            </div>
          </div>
        </li>)}</ul>)}
    </section>
  </div>;
}
