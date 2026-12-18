import { currencyLabel } from './priceDisplay';
import { useEffect, useState } from 'react';
import { api, type CashRegisters, type Reservation, type ReservationStatus, type StockLocation } from '../../shared/api/client';
import { ReservationDepositForm } from './ReservationDepositForm';
import { paymentLabels } from './SalePayments';

const pageSize = 20;
const statusLabels: Record<ReservationStatus, string> = {
  ACTIVE: 'Activas', FULFILLED: 'Entregadas', CANCELLED: 'Canceladas', EXPIRED: 'Vencidas',
};

/** Items put aside for a customer. New ones are made from the cart («Reservar con seña»). */
export function Reservations({ storeId, registers, revision, disabled, onPending, onChanged, onCheckout, onClose, depositFor = '' }: {
  storeId: string; locations: StockLocation[]; registers: CashRegisters; revision: number; disabled: boolean;
  onPending: (value: boolean) => void; onChanged: () => void; /** Leave it out where the panel is a tab and is not closed. */ onClose?: () => void;
  onCheckout: (reservation: Reservation) => void;
  /** A reservation just made from the cart: its deposit form opens right away. */
  depositFor?: string;
}) {
  const [now, setNow] = useState(Date.now);
  const [status, setStatus] = useState<ReservationStatus>('ACTIVE');
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<{ key: string; page?: { items: Reservation[]; hasMore: boolean }; error?: string } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [depositTarget, setDepositTarget] = useState<string | null>(depositFor || null);
  const [depositLocked, setDepositLocked] = useState(false);
  const [cancelTarget, setCancelTarget] = useState('');
  const key = [storeId, status, offset, revision].join(':');
  const current = result?.key === key ? result : null;
  const locked = disabled || busy || depositLocked;
  const dates = new Intl.DateTimeFormat('es-AR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: registers.timezone });

  useEffect(() => {
    let active = true;
    void api.reservations(storeId, status, offset).then((page) => {
      if (active) setResult({ key, page });
    }).catch((cause: unknown) => {
      if (active) setResult({ key, error: errorMessage(cause) });
    });
    return () => { active = false; };
  }, [key, offset, status, storeId]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, []);

  async function release(id: string, action: 'cancel' | 'expire') {
    if (locked) return;
    setBusy(true);
    setNotice('');
    setError('');
    onPending(true);
    try {
      await api.releaseReservation(id, storeId, action);
      setDepositTarget(null);
      setNotice(action === 'expire' ? 'Vencimiento registrado.' : 'Reserva cancelada.');
      setOffset(0);
      onChanged();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
      onPending(false);
    }
  }

  return <section className="sale-panel" aria-labelledby="reservations-title">
    <div className="sale-panel-head">
      <h3 id="reservations-title">Reservas</h3>
      <div className="sale-tabs" role="group" aria-label="Qué reservas ver">
        {(Object.keys(statusLabels) as ReservationStatus[]).map(value => <button key={value} type="button" aria-pressed={status === value} disabled={locked}
          onClick={() => { setStatus(value); setDepositTarget(null); setOffset(0); }}>{statusLabels[value]}</button>)}
      </div>
      {onClose && <button type="button" className="sale-x" aria-label="Cerrar reservas" onClick={onClose}>×</button>}
    </div>
    {error && <p role="alert" className="sale-note-error">{error}</p>}
    {notice && <p role="status" className="sale-note-ok">{notice}</p>}
    {!current && <p role="status">Buscando reservas…</p>}
    {current?.error && <p role="alert" className="sale-note-error">{current.error}</p>}
    {current?.page?.items.length === 0 && <p className="sale-panel-empty">{status === 'ACTIVE' ? 'No hay reservas. Para reservar, armá el carrito y tocá «Reservar con seña».' : 'No hay reservas acá.'}</p>}
    {current?.page && current.page.items.length > 0 && <ul className="sale-reservation-list">{current.page.items.map((item) => {
      const expired = item.expiresAt !== null && new Date(item.expiresAt).getTime() <= now;
      return <li key={item.id} data-expired={expired || undefined}>
        <div className="sale-reservation-main">
          <strong>{item.customerName}</strong>
          <small>{item.items.map(line => line.quantity + ' × ' + line.product + (line.size ? ' ' + line.size : '')).join(' · ')}</small>
          <small>{item.expiresAt ? (expired ? 'Venció el ' : 'Hasta el ') + dates.format(new Date(item.expiresAt)) : 'Sin fecha límite'}
            {item.deposit ? ' · Dejó ' + currencyLabel(registers.currency) + ' ' + item.deposit.amount.replace('.', ',') + ' (' + paymentLabels[item.deposit.method].toLowerCase() + ')' : ' · Sin seña'}
            {item.deposit && (item.status === 'CANCELLED' || item.status === 'EXPIRED') && ' · Seña por devolver'}</small>
        </div>
        {item.status === 'ACTIVE' && <div className="sale-reservation-actions">
          <button type="button" className="sale-primary small" disabled={locked || expired} onClick={() => { setDepositTarget(null); onCheckout(item); }}>Retira hoy</button>
          {!item.deposit && <button type="button" className="sale-secondary small" disabled={locked || expired} onClick={() => setDepositTarget(depositTarget === item.id ? null : item.id)}>Cobrar seña</button>}
          {expired && <button type="button" className="sale-secondary small" disabled={locked} onClick={() => void release(item.id, 'expire')}>Marcar vencida</button>}
          {cancelTarget === item.id ? <span className="sale-confirm-clear">¿Cancelar? <button type="button" className="sale-link danger" disabled={locked}
            onClick={() => { setCancelTarget(''); void release(item.id, 'cancel'); }}>Sí</button><button type="button" className="sale-link" onClick={() => setCancelTarget('')}>No</button></span>
            : <button type="button" className="sale-link danger" disabled={locked} onClick={() => setCancelTarget(item.id)}>Cancelar</button>}
        </div>}
        {depositTarget === item.id && <ReservationDepositForm storeId={storeId} reservationId={item.id} registers={registers}
          disabled={disabled || busy} onPending={(pending) => { setDepositLocked(pending); onPending(pending); }}
          onSaved={() => { setDepositTarget(null); setNotice('Seña cobrada.'); onChanged(); }} onClose={() => setDepositTarget(null)} />}
      </li>;
    })}</ul>}
    {(offset > 0 || current?.page?.hasMore) && <nav className="sale-pages" aria-label="Páginas de reservas">
      <button type="button" className="sale-secondary small" disabled={locked || offset === 0} onClick={() => setOffset(offset - pageSize)}>Anteriores</button>
      <button type="button" className="sale-secondary small" disabled={locked || !current?.page?.hasMore} onClick={() => setOffset(offset + pageSize)}>Siguientes</button>
    </nav>}
  </section>;
}

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : 'No pudimos completar la operación de reserva.';
}
