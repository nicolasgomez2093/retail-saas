import { useEffect, useId, useState, type ReactNode } from 'react';
import { api, type CashEntry, type CashEntryDetail } from '../../shared/api/client';
import { routeHref } from '../../app/routes';

type Show = { display: (value: string) => string; dates: Intl.DateTimeFormat };

/** What the line is, in words: whose payment, of which sale or change. */
function describe(kind: string, detail: CashEntryDetail | undefined, reason: string): { title: string; lines: ReactNode[] } {
  if (!detail) return { title: reason, lines: [] };
  const sale = detail.saleNumber ? 'venta N.º ' + detail.saleNumber : '';
  const customer = detail.customer;
  // «×2» stays next to its garment when the line wraps.
  const together = (value: string) => value.replaceAll(' ×', '\u00a0×');
  const products = together(detail.products);
  const returned = together(detail.returned);
  switch (kind) {
    case 'sale': return { title: sale ? 'Venta N.º ' + detail.saleNumber : reason, lines: [customer || 'Consumidor final', products] };
    case 'on_credit': return { title: 'Fiado a ' + (customer || 'cliente sin nombre'), lines: ['Venta N.º ' + detail.saleNumber, products] };
    case 'receivable': return { title: (customer || 'Cliente sin nombre') + ' pagó fiado', lines: ['De la ' + sale, products] };
    case 'deposit': return { title: 'Seña de ' + (customer || 'cliente sin nombre'), lines: [sale ? 'Ya entregada en la ' + sale : 'Reserva', products] };
    case 'exchange': return { title: 'Diferencia por cambio en la ' + sale, lines: [customer, returned && 'Devolvió: ' + returned, products && 'Se llevó: ' + products] };
    case 'refund': return { title: 'Devolución de la ' + sale, lines: [customer, returned && 'Devolvió: ' + returned] };
    case 'credit_left': return { title: 'Quedó a favor de ' + (customer || 'cliente sin nombre'), lines: ['Por la ' + sale, returned && 'Devolvió: ' + returned] };
    case 'credit_fiado': return { title: (customer || 'Cliente sin nombre') + ' pagó fiado con su saldo a favor', lines: ['De la ' + sale, products] };
    case 'manual_in': return { title: reason, lines: ['Pusieron plata en la caja'] };
    case 'manual_out': return { title: reason, lines: ['Sacaron plata de la caja'] };
    default: return { title: reason, lines: [] };
  }
}

type Line = Show & { kind: string; reason?: string; amount: string; createdAt: string; detail?: CashEntryDetail };

const signed = (amount: string, display: Show['display']) => amount.startsWith('-') ? '− ' + display(amount.slice(1)) : '+ ' + display(amount);

/** The way from a line to its sale, or to the reservations while the garments were not delivered. */
function SaleLink({ kind, detail }: { kind: string; detail?: CashEntryDetail }) {
  if (detail?.saleNumber && detail.canOpenSale) return <a className="cash-entry-link" href={routeHref('ventas', new URLSearchParams({ venta: detail.saleNumber }))}
    aria-label={'Ver venta N.º ' + detail.saleNumber}>Ver venta ›</a>;
  if (kind === 'deposit' && detail && !detail.saleNumber) return <a className="cash-entry-link" href={routeHref('ventas', new URLSearchParams({ reservas: '1' }))}>Ver reservas ›</a>;
  return null;
}

/** One payment, with who it belongs to and the way to its sale. */
function EntryLine({ kind, reason = '', amount, createdAt, detail, display, dates }: Line) {
  const { title, lines } = describe(kind, detail, reason);
  return <li>
    <div className="cash-entry-text">
      <b>{title}</b>
      {lines.filter(Boolean).map((line, index) => <span key={index}>{line}</span>)}
      <small>{dates.format(new Date(createdAt))}{detail?.recordedBy ? ' · Lo registró ' + detail.recordedBy : ''}</small>
      <SaleLink kind={kind} detail={detail} />
    </div>
    <strong data-tone={amount.startsWith('-') ? 'out' : 'in'}>{kind === 'on_credit' ? display(amount) : signed(amount, display)}</strong>
  </li>;
}

/** A cash movement in one line: what it was, when and how much. The rest opens on tap. */
export function MovementLine({ kind, reason = '', amount, createdAt, detail, display, dates }: Line) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const { title, lines } = describe(kind, detail, reason);
  return <li>
    <button type="button" className="cash-method-toggle" aria-expanded={open} aria-controls={uid} onClick={() => setOpen(!open)}>
      <span>{title}<small>{dates.format(new Date(createdAt))}</small></span><b data-tone={amount.startsWith('-') ? 'out' : 'in'}>{signed(amount, display)}</b>
    </button>
    <div id={uid} className="cash-entry-text cash-movement-detail" hidden={!open}>
      {lines.filter(Boolean).map((line, index) => <span key={index}>{line}</span>)}
      {detail?.recordedBy && <small>Lo registró {detail.recordedBy}</small>}
      <SaleLink kind={kind} detail={detail} />
    </div>
  </li>;
}

/** A payment method of the session that opens into the payments that make its total. */
export function MethodEntries({ storeId, sessionId, method, name, note, amount, revision, display, dates }: Show & {
  storeId: string; sessionId: string; method: string; name: string; note: string; amount: string;
  /** A new summary means new money: the open detail is asked again so it always adds up to the total. */
  revision: unknown;
}) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  return <li className={method === 'on_credit' ? 'cash-method cash-method-credit' : 'cash-method'}>
    <button type="button" className="cash-method-toggle" aria-expanded={open} aria-controls={uid} onClick={() => setOpen(!open)}>
      <span>{name}{note && <small>{note}</small>}</span><b>{amount}</b>
    </button>
    <div id={uid} hidden={!open}>
      {open && <EntryList storeId={storeId} sessionId={sessionId} method={method} revision={revision} display={display} dates={dates} />}
    </div>
  </li>;
}

function EntryList({ storeId, sessionId, method, revision, display, dates }: Show & { storeId: string; sessionId: string; method: string; revision: unknown }) {
  const [page, setPage] = useState<{ items: CashEntry[]; hasMore: boolean } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    void api.cashEntries(storeId, sessionId, method, 0).then((result) => { if (active) { setPage(result); setError(''); } })
      .catch((cause: unknown) => { if (active) setError(problem(cause)); });
    return () => { active = false; };
  }, [storeId, sessionId, method, revision, retry]);

  async function more() {
    if (!page || busy) return;
    setBusy(true);
    try {
      const next = await api.cashEntries(storeId, sessionId, method, page.items.length);
      setPage({ items: [...page.items, ...next.items], hasMore: next.hasMore });
      setError('');
    } catch (cause) { setError(problem(cause)); } finally { setBusy(false); }
  }

  return <>
    {error && <p role="alert">{error} <button type="button" className="cash-entry-link" onClick={() => setRetry((value) => value + 1)}>Reintentar</button></p>}
    {!page && !error && <p role="status" className="cash-detail-empty">Buscando el detalle…</p>}
    {page && <ul className="cash-entries">
      {page.items.map((item, index) => <EntryLine key={index} kind={method !== 'store_credit' ? item.kind : item.kind === 'refund' ? 'credit_left' : item.kind === 'receivable' ? 'credit_fiado' : item.kind} amount={item.amount} createdAt={item.createdAt} detail={item.detail} display={display} dates={dates} />)}
    </ul>}
    {page?.hasMore && <button type="button" className="cash-secondary" disabled={busy} onClick={() => void more()}>Ver más</button>}
  </>;
}

function problem(cause: unknown) {
  return cause instanceof Error ? cause.message : 'No pudimos cargar el detalle.';
}
