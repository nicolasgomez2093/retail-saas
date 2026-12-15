import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  api, type SellerCommission, type SellerCommissionDetail, type SellerCommissions, type SellerMovementKind, type SellerSettlement,
} from '../../shared/api/client';
import { Modal } from '../purchases/PurchaseParts';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { FilterBar, FilterChips } from '../../shared/ui/FilterBar';
import { money, percent, shortDate, signedMoney } from './format';
import { dateKey } from './salesWindow';
import { periodContaining, periodHint, periodKinds, periodTitle, stepPeriod, type DateRange, type PeriodKind } from './sellerPeriods';
import './seller-commissions.css';

const kindLabels: Record<SellerMovementKind, string> = { sale: 'Venta', credit_payment: 'Cobro de fiado', return: 'Devolución', exchange: 'Cambio' };
type DetailTab = 'movements' | 'payments';
const sameDates = (item: DateRange, other: DateRange) =>
  item.fromDate === other.fromDate && item.toDate === other.toDate;
const periodText = (range: { fromDate: string; toDate: string }) => range.fromDate === range.toDate
  ? shortDate(range.fromDate) : 'del ' + shortDate(range.fromDate) + ' al ' + shortDate(range.toDate);

/** Reportes → Vendedores: each seller's commission for a period, the summary to send them and the record of what was paid. */
export function SellerCommissionsView({ active }: { active: boolean }) {
  const uid = useId();
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const today = dateKey(new Date(), timezone);
  const [kind, setKind] = useState<PeriodKind>('week');
  const [range, setRange] = useState<DateRange>(() => periodContaining('week', today));
  const [formError, setFormError] = useState('');
  const [detail, setDetail] = useState<{ seller: SellerCommission; tab: DetailTab } | null>(null);
  // The current period is the last one with something to look at: the arrow does not go into the future.
  const atPresent = range.toDate >= today;
  const hint = periodHint(kind, range, today);

  function chooseKind(next: PeriodKind) {
    setKind(next);
    setFormError('');
    if (next !== 'custom') setRange(periodContaining(next, range.toDate < today ? range.toDate : today));
  }
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([range, revision]);
  const [result, setResult] = useState<{ key: string; data?: SellerCommissions; error?: string } | null>(null);
  const [summary, setSummary] = useState<SellerCommission | null>(null);
  const [paying, setPaying] = useState<SellerCommission | null>(null);
  const [notice, setNotice] = useState('');
  const opener = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!active) return;
    let live = true;
    void api.sellerCommissions(range.fromDate, range.toDate).then((data) => {
      if (!live) return;
      setResult({ key, data });
      setTimezone(data.timezone);
    }).catch((cause: unknown) => { if (live) setResult({ key, error: cause instanceof Error ? cause.message : 'No pudimos calcular las comisiones.' }); });
    return () => { live = false; };
  }, [active, key, range.fromDate, range.toDate]);

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const next = { fromDate: String(fields.get('fromDate') ?? ''), toDate: String(fields.get('toDate') ?? '') };
    if (!next.fromDate || !next.toDate) return setFormError('Elegí las dos fechas.');
    if (next.fromDate > next.toDate) return setFormError('La fecha Desde debe ser igual o anterior a la fecha Hasta.');
    setFormError('');
    setRange(next);
  }

  const [undo, setUndo] = useState<{ item: SellerCommission; settlementId: string; busy?: boolean; error?: string } | null>(null);
  function unsettle(item: SellerCommission, settlementId: string) { setUndo({ item, settlementId }); }
  async function confirmUnsettle() {
    if (!undo) return;
    setUndo({ ...undo, busy: true, error: '' });
    try {
      await api.unsettleSeller(undo.item.sellerId, undo.settlementId);
      setNotice('Se anuló el pago de ' + undo.item.name + '.');
      setUndo(null);
      setRevision((value) => value + 1);
    } catch (cause) {
      setUndo({ ...undo, busy: false, error: cause instanceof Error ? cause.message : 'No pudimos anular el pago.' });
    }
  }

  const current = result?.key === key ? result : null;
  const data = current?.data;
  const total = data?.items.reduce((sum, item) => sum + Math.round(Number(item.commission) * 100), 0) ?? 0;

  return <section className="sc" aria-labelledby={uid}>
    <ConfirmDialog open={!!undo} danger title={'¿Estás seguro de anular el pago a ' + (undo?.item.name ?? '') + '?'} confirmLabel="Sí, anular el pago"
      busy={undo?.busy} error={undo?.error} onCancel={() => setUndo(null)} onConfirm={() => void confirmUnsettle()}>
      <p>La comisión de ese período vuelve a figurar como pendiente de pago.</p>
    </ConfirmDialog>
    <FilterBar label="Período de las comisiones" className="fb-card">
      <div className="fb-row sc-period">
        <FilterChips label="Cómo liquidás" value={kind} onChange={chooseKind} options={periodKinds.map((entry) => ({ value: entry.id, label: entry.label }))} />
        {kind === 'custom' ? <form className="sc-custom" aria-label="Fechas de las comisiones" onSubmit={apply}>
          <label>Desde<input name="fromDate" type="date" max="9999-12-31" defaultValue={range.fromDate} key={'from' + range.fromDate} /></label>
          <label>Hasta<input name="toDate" type="date" max="9999-12-31" defaultValue={range.toDate} key={'to' + range.toDate} /></label>
          <button className="pu-btn primary">Ver</button>
        </form> : <div className="sc-stepper">
          <button type="button" className="sc-arrow" aria-label={'Anterior: ' + periodTitle(kind, stepPeriod(kind, range, -1))} onClick={() => setRange(stepPeriod(kind, range, -1))}>‹</button>
          <div className="sc-current" aria-live="polite"><b>{periodTitle(kind, range)}</b><small>{hint || '\u00a0'}</small></div>
          <button type="button" className="sc-arrow" disabled={atPresent} aria-label={'Siguiente: ' + periodTitle(kind, stepPeriod(kind, range, 1))} onClick={() => setRange(stepPeriod(kind, range, 1))}>›</button>
          {!atPresent && <button type="button" className="pu-btn sc-today" onClick={() => setRange(periodContaining(kind, today))}>Ir a hoy</button>}
        </div>}
      </div>
      {formError && <p className="pu-alert sr-inline" role="alert">{formError}</p>}
    </FilterBar>

    <div className="pu-card">
      <div className="pu-panelhead"><div>
        <h3 id={uid}>Comisiones {periodText(range)}</h3>
        <p>Sobre el precio del ticket. Lo fiado cuenta cuando el cliente lo paga; las devoluciones y los cambios se descuentan el día que se hacen.</p>
      </div>{data && data.items.length > 0 && <div className="sc-total"><small>Total a pagar</small><b>{signedMoney(data.currency, (total / 100).toFixed(2))}</b></div>}</div>
      {notice && <p className="pu-note" role="status">{notice}</p>}
      {active && !current && <p className="pu-status" role="status">Calculando comisiones…</p>}
      {current?.error && <div className="pu-panelbody"><p className="pu-alert" role="alert">{current.error}</p>
        <button type="button" className="pu-btn" onClick={() => setRevision((value) => value + 1)}>Reintentar</button></div>}
      {data && (data.items.length === 0 ? <div className="pu-empty"><h3>Todavía no hay vendedores</h3>
        <p>Cargalos en Configuración › Vendedores. Desde ese momento, cada venta pide quién la hizo.</p></div>
        : <ul className="sc-list">{data.items.map((item) => {
          const exact = item.settlements.find((settlement) => sameDates(settlement, range));
          const overlapping = item.settlements.filter((settlement) => settlement !== exact);
          const changed = exact && exact.commission !== item.commission;
          return <li key={item.sellerId} className={'sc-row' + (exact ? ' paid' : '')}>
            <div className="sc-name"><b>{item.name}</b>
              <small>{percent(item.percent)} {item.ownPercent ? 'propio' : 'general'} · {item.count === 1 ? '1 movimiento' : item.count + ' movimientos'}{item.status === 'inactive' ? ' · dado de baja' : ''}</small></div>
            <dl className="sc-figures">
              <div><dt>Ventas</dt><dd>{money(data.currency, item.sales)}</dd></div>
              <div><dt>Cobros de fiado</dt><dd>{money(data.currency, item.collected)}</dd></div>
              <div><dt>Devoluciones y cambios</dt><dd>{signedMoney(data.currency, (Number(item.returns) + Number(item.exchanges)).toFixed(2))}</dd></div>
              <div><dt>Total comisionable</dt><dd>{signedMoney(data.currency, item.base)}</dd></div>
              <div className="sc-commission"><dt>Comisión</dt><dd>{signedMoney(data.currency, item.commission)}</dd></div>
            </dl>
            <div className="sc-state">
              {exact ? <p className="sc-paid">✓ Pagada el {new Date(exact.paidAt).toLocaleDateString('es-AR', { timeZone: data.timezone })}: {money(data.currency, exact.commission)}
                {exact.note && <small>{exact.note}</small>}
                {changed && <small className="warn">Después del pago hubo cobros o devoluciones: hoy da {signedMoney(data.currency, item.commission)}.</small>}</p>
                : overlapping.length ? <p className="sc-partial">Hay pagos registrados que cubren parte de estas fechas:
                  {overlapping.map((settlement) => <small key={settlement.id}>{periodText(settlement)} · {money(data.currency, settlement.commission)}</small>)}</p>
                  : <p className="sc-pending">Sin pagar</p>}
              <div className="sc-actions">
                <button type="button" className="pu-btn" onClick={(event) => { opener.current = event.currentTarget; setDetail({ seller: item, tab: 'movements' }); }}>Ventas y pagos</button>
                <button type="button" className="pu-btn" onClick={(event) => { opener.current = event.currentTarget; setSummary(item); }}>Resumen para enviar</button>
                {exact ? <button type="button" className="pu-btn" onClick={() => void unsettle(item, exact.id)}>Anular pago</button>
                  : !overlapping.length && <button type="button" className="pu-btn primary" onClick={(event) => { opener.current = event.currentTarget; setPaying(item); }}>Marcar como pagada</button>}
              </div>
            </div>
          </li>;
        })}</ul>)}
    </div>
    {detail && data && <DetailDialog seller={detail.seller} tab={detail.tab} range={range} data={data} returnTo={opener.current}
      onTab={(tab) => setDetail({ ...detail, tab })} onClose={() => setDetail(null)}
      onUnsettle={(settlementId) => { setDetail(null); void unsettle(detail.seller, settlementId); }}
      onShowPeriod={(next) => { setDetail(null); setKind('custom'); setRange(next); }} />}
    {summary && <SummaryDialog seller={summary} range={range} returnTo={opener.current} onClose={() => setSummary(null)} />}
    {paying && data && <PayDialog seller={paying} range={range} currency={data.currency} returnTo={opener.current} onClose={() => setPaying(null)}
      onPaid={() => { setNotice('Quedó registrado el pago de ' + paying.name + ' ' + periodText(range) + '.'); setPaying(null); setRevision((value) => value + 1); }} />}
  </section>;
}

function PayDialog({ seller, range, currency, returnTo, onClose, onPaid }: {
  seller: SellerCommission; range: { fromDate: string; toDate: string }; currency: string; returnTo: HTMLElement | null; onClose: () => void; onPaid: () => void;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function pay() {
    setBusy(true);
    setError('');
    try {
      await api.settleSeller(seller.sellerId, range.fromDate, range.toDate, note);
      onPaid();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos registrar el pago.');
      setBusy(false);
    }
  }
  return <Modal title={'Pago a ' + seller.name} returnTo={returnTo} busy={busy} onClose={onClose} footer={<>
    <button type="button" className="pu-btn" disabled={busy} onClick={onClose}>Cancelar</button>
    <button type="button" className="pu-btn primary" disabled={busy} onClick={() => void pay()}>{busy ? 'Registrando…' : 'Registrar pago'}</button>
  </>}>
    <p>Queda asentado que le pagaste a <b>{seller.name}</b> la comisión {periodText(range)}: <b>{signedMoney(currency, seller.commission)}</b> ({percent(seller.percent)} de {signedMoney(currency, seller.base)}).</p>
    <p className="pu-hint">Se guarda tal como está hoy. Si después se cobra un fiado o hay una devolución de esas ventas, vas a ver la diferencia en esa fecha.</p>
    <label className="pu-label">Nota (opcional)<input value={note} maxLength={200} disabled={busy} placeholder="Ej. pagado en efectivo" onChange={(event) => setNote(event.target.value)} /></label>
    {error && <p className="pu-alert" role="alert">{error}</p>}
  </Modal>;
}

function SummaryDialog({ seller, range, returnTo, onClose }: {
  seller: SellerCommission; range: { fromDate: string; toDate: string }; returnTo: HTMLElement | null; onClose: () => void;
}) {
  const [detail, setDetail] = useState<SellerCommissionDetail | { error: string } | null>(null);
  const [downloading, setDownloading] = useState(false);
  useEffect(() => {
    let live = true;
    void api.sellerCommission(seller.sellerId, range.fromDate, range.toDate).then((data) => { if (live) setDetail(data); })
      .catch((cause: unknown) => { if (live) setDetail({ error: cause instanceof Error ? cause.message : 'No pudimos armar el resumen.' }); });
    return () => { live = false; };
  }, [seller.sellerId, range.fromDate, range.toDate]);

  async function downloadCSV() {
    setDownloading(true);
    try {
      const data = await api.downloadSellerCommissionCSV(seller.sellerId, range.fromDate, range.toDate);
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      link.href = url;
      link.download = `comisiones-${seller.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${range.fromDate}-a-${range.toDate}.csv`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10000);
    } finally {
      setDownloading(false);
    }
  }

  const ready = detail && !('error' in detail) ? detail : null;
  return <Modal wide title={'Resumen de ' + seller.name} returnTo={returnTo} onClose={onClose} footer={<>
    <button type="button" className="pu-btn" onClick={onClose}>Cerrar</button>
    <button type="button" className="pu-btn" disabled={!ready || downloading} onClick={() => void downloadCSV()}>Descargar Excel (CSV)</button>
    <button type="button" className="pu-btn primary" disabled={!ready} onClick={() => window.print()}>Imprimir o guardar PDF</button>
  </>}>
    {!detail && <p className="pu-status" role="status">Armando el resumen…</p>}
    {detail && 'error' in detail && <p className="pu-alert" role="alert">{detail.error}</p>}
    {ready && <>
      <p className="pu-hint">Guardalo como PDF desde «Imprimir» y mandáselo a {seller.name}: está cada venta, cobro y devolución que suma o resta.</p>
      <div className="sc-preview"><SummaryBody detail={ready} /></div>
      {createPortal(<div className="sc-print" aria-hidden="true"><SummaryBody detail={ready} /></div>, document.body)}
    </>}
  </Modal>;
}

function SummaryBody({ detail }: { detail: SellerCommissionDetail }) {
  const item = detail.items[0];
  const when = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: detail.timezone });
  const exact = item.settlements.find((settlement) => sameDates(settlement, detail));
  return <article className="sc-sheet">
    <div className="sc-sheet-head">
      <small>{detail.merchant}</small>
      <h2>Resumen de comisiones</h2>
      <p><b>{item.name}</b> · {periodText(detail)} · Comisión {percent(item.percent)}</p>
    </div>
    <table>
      <thead><tr><th scope="col">Fecha</th><th scope="col">Movimiento</th><th scope="col">Venta</th><th scope="col">Productos</th><th scope="col" className="num">Importe</th></tr></thead>
      <tbody>{detail.movements.length === 0 ? <tr><td colSpan={5}>Sin movimientos en estas fechas.</td></tr>
        : detail.movements.map((movement, index) => <tr key={index}>
          <td>{when.format(new Date(movement.at))}</td>
          <td>{kindLabels[movement.kind]}{Number(movement.onCredit) > 0 && <small>{money(detail.currency, movement.onCredit)} quedó fiado: cuenta cuando lo paguen</small>}</td>
          <td>N.º {movement.saleNumber}{movement.storeCode ? ' · ' + movement.storeCode : ''}</td>
          <td className="sc-products">{movement.products}</td>
          <td className="num">{signedMoney(detail.currency, movement.amount)}</td>
        </tr>)}</tbody>
    </table>
    <dl>
      <div><dt>Ventas cobradas</dt><dd>{money(detail.currency, item.sales)}</dd></div>
      <div><dt>Cobros de fiado</dt><dd>{money(detail.currency, item.collected)}</dd></div>
      <div><dt>Devoluciones</dt><dd>{signedMoney(detail.currency, item.returns)}</dd></div>
      <div><dt>Cambios</dt><dd>{signedMoney(detail.currency, item.exchanges)}</dd></div>
      <div className="strong"><dt>Total comisionable</dt><dd>{signedMoney(detail.currency, item.base)}</dd></div>
      <div className="strong"><dt>Comisión ({percent(item.percent)})</dt><dd>{signedMoney(detail.currency, item.commission)}</dd></div>
    </dl>
    <div className="sc-sheet-foot">
      {exact ? <p>Pagada el {new Date(exact.paidAt).toLocaleDateString('es-AR', { timeZone: detail.timezone })}: {money(detail.currency, exact.commission)}.{exact.note ? ' ' + exact.note : ''}</p>
        : <p>Pendiente de pago.</p>}
      <p>Se calcula sobre el precio del ticket. Lo vendido fiado cuenta cuando el cliente lo paga. Las devoluciones y cambios se descuentan el día en que se hacen.</p>
    </div>
  </article>;
}

/** Everything about one seller: the movements of the period with date, time and products, and every payment made so far. */
function DetailDialog({ seller, tab, range, data, returnTo, onTab, onClose, onUnsettle, onShowPeriod }: {
  seller: SellerCommission; tab: DetailTab; range: DateRange; data: SellerCommissions; returnTo: HTMLElement | null;
  onTab: (tab: DetailTab) => void; onClose: () => void; onUnsettle: (settlementId: string) => void; onShowPeriod: (range: DateRange) => void;
}) {
  const [movements, setMovements] = useState<SellerCommissionDetail | { error: string } | null>(null);
  const [payments, setPayments] = useState<{ items: SellerSettlement[] } | { error: string } | null>(null);
  useEffect(() => {
    let live = true;
    void api.sellerCommission(seller.sellerId, range.fromDate, range.toDate).then((value) => { if (live) setMovements(value); })
      .catch((cause: unknown) => { if (live) setMovements({ error: cause instanceof Error ? cause.message : 'No pudimos traer las ventas.' }); });
    void api.sellerSettlements(seller.sellerId).then((value) => { if (live) setPayments(value); })
      .catch((cause: unknown) => { if (live) setPayments({ error: cause instanceof Error ? cause.message : 'No pudimos traer los pagos.' }); });
    return () => { live = false; };
  }, [seller.sellerId, range.fromDate, range.toDate]);

  const day = new Intl.DateTimeFormat('es-AR', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: data.timezone });
  const hour = new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', timeZone: data.timezone });
  const paidOn = (value: string) => new Date(value).toLocaleDateString('es-AR', { timeZone: data.timezone });
  const paidItems = payments && !('error' in payments) ? payments.items : null;
  const paidTotal = paidItems?.reduce((sum, item) => sum + Math.round(Number(item.commission) * 100), 0) ?? 0;

  return <Modal wide title={seller.name} returnTo={returnTo} onClose={onClose} footer={<button type="button" className="pu-btn" onClick={onClose}>Cerrar</button>}>
    <div className="sc-tabs" role="tablist" aria-label={'Datos de ' + seller.name}>
      <button type="button" role="tab" aria-selected={tab === 'movements'} onClick={() => onTab('movements')}>Ventas {periodText(range)}</button>
      <button type="button" role="tab" aria-selected={tab === 'payments'} onClick={() => onTab('payments')}>
        Pagos realizados{paidItems ? ' (' + paidItems.length + ')' : ''}</button>
    </div>
    {tab === 'movements' && <div role="tabpanel">
      {!movements && <p className="pu-status" role="status">Buscando las ventas…</p>}
      {movements && 'error' in movements && <p className="pu-alert" role="alert">{movements.error}</p>}
      {movements && !('error' in movements) && (movements.movements.length === 0
        ? <p className="pu-empty-line">{seller.name} no tuvo ventas, cobros ni devoluciones en estas fechas.</p>
        : <div className="sc-table-wrap"><table className="sc-moves">
          <thead><tr><th scope="col">Día</th><th scope="col">Hora</th><th scope="col">Ticket</th><th scope="col">Productos</th><th scope="col">Movimiento</th><th scope="col" className="num">Importe</th></tr></thead>
          <tbody>{movements.movements.map((movement, index) => {
            const at = new Date(movement.at);
            return <tr key={index} className={Number(movement.amount) < 0 ? 'minus' : undefined}>
              <td className="sc-nowrap">{day.format(at)}</td><td className="sc-nowrap">{hour.format(at)}</td>
              <td>N.º {movement.saleNumber}{movement.storeCode ? <small>{movement.storeCode}</small> : null}</td>
              <td className="sc-products">{movement.products || '—'}</td>
              <td>{kindLabels[movement.kind]}{Number(movement.onCredit) > 0 && <small>{money(data.currency, movement.onCredit)} fiado: cuenta al cobrarse</small>}</td>
              <td className="num">{signedMoney(data.currency, movement.amount)}</td>
            </tr>;
          })}</tbody>
          <tfoot><tr><th scope="row" colSpan={5}>Total comisionable · comisión {percent(seller.percent)}</th>
            <td className="num"><b>{signedMoney(data.currency, seller.base)}</b><small>{signedMoney(data.currency, seller.commission)}</small></td></tr></tfoot>
        </table></div>)}
    </div>}
    {tab === 'payments' && <div role="tabpanel">
      {!payments && <p className="pu-status" role="status">Buscando los pagos…</p>}
      {payments && 'error' in payments && <p className="pu-alert" role="alert">{payments.error}</p>}
      {paidItems && (paidItems.length === 0 ? <p className="pu-empty-line">Todavía no registraste pagos a {seller.name}.</p> : <>
        <p className="sc-paid-total">Le pagaste en total <b>{money(data.currency, (paidTotal / 100).toFixed(2))}</b> en {paidItems.length === 1 ? '1 pago' : paidItems.length + ' pagos'}.</p>
        <div className="sc-table-wrap"><table className="sc-moves">
          <thead><tr><th scope="col">Período</th><th scope="col">Pagado el</th><th scope="col" className="num">Vendido</th><th scope="col" className="num">Comisión</th><th scope="col">Nota</th><th scope="col"><span className="pos-sr-only">Acciones</span></th></tr></thead>
          <tbody>{paidItems.map((item) => <tr key={item.id}>
            <td className="sc-nowrap">{shortDate(item.fromDate)} al<br />{shortDate(item.toDate)}</td><td className="sc-nowrap">{paidOn(item.paidAt)}</td>
            <td className="num">{signedMoney(data.currency, item.base)}<small>{percent(item.percent)}</small></td>
            <td className="num"><b>{money(data.currency, item.commission)}</b></td>
            <td className="sc-note">{item.note || '—'}</td>
            <td className="sc-row-actions">
              <button type="button" className="pu-btn" onClick={() => onShowPeriod({ fromDate: item.fromDate, toDate: item.toDate })}>Ver período</button>
              <button type="button" className="pu-btn" onClick={() => onUnsettle(item.id)}>Anular</button>
            </td>
          </tr>)}</tbody>
        </table></div>
      </>)}
    </div>}
  </Modal>;
}
