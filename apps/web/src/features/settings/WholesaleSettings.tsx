import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../../shared/api/client';
import './payment-adjustments.css';

/** Wholesale sales: always paid in cash, with their own discount. A sale is wholesale when the customer is marked
 * as one, or when it reaches a number of units (then the seller can also leave the customer marked). */
export function WholesaleSettings() {
  const [percent, setPercent] = useState<string | null>(null);
  const [units, setUnits] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    void api.wholesaleSettings().then((data) => {
      if (!current) return;
      setPercent(data.cashPercent ? String(-data.cashPercent) : '');
      setUnits(data.minUnits ? String(data.minUnits) : '');
    }).catch(() => { if (current) setError('No pudimos leer la configuración de mayoristas.'); });
    return () => { current = false; };
  }, []);

  const badPercent = percent !== null && percent !== '' && !(Number(percent) >= 1 && Number(percent) <= 50);
  const badUnits = units !== '' && !(Number(units) >= 1 && Number(units) <= 10000);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (percent === null || busy || badPercent || badUnits) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const saved = await api.saveWholesaleSettings({ cashPercent: percent ? -Number(percent) : 0, minUnits: units ? Number(units) : 0 });
      setPercent(saved.cashPercent ? String(-saved.cashPercent) : '');
      setUnits(saved.minUnits ? String(saved.minUnits) : '');
      setMessage('Guardado. Se aplica en las próximas ventas mayoristas en efectivo.');
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 403 ? 'Solo quien administra precios puede cambiar este ajuste.'
        : cause instanceof Error ? cause.message : 'No pudimos guardar el ajuste.');
    } finally {
      setBusy(false);
    }
  }

  return <section className="label-settings-card payment-adjust-card" aria-labelledby="wholesale-title">
    <h3 id="wholesale-title">Mayoristas</h3>
    <p className="payment-adjust-help">Las ventas mayoristas se cobran <b>en efectivo</b> con este descuento, en lugar del descuento general de efectivo.
      Una venta es mayorista cuando el cliente está marcado como mayorista (en su ficha) o cuando lleva la cantidad mínima de prendas.</p>
    {percent === null && !error && <p role="status">Cargando…</p>}
    {percent !== null && <form onSubmit={(event) => void save(event)}>
      <ul className="payment-adjust-rows">
        <li>
          <span className="payment-adjust-name">Descuento en efectivo</span>
          <label className="payment-adjust-value">
            <span className="pos-sr-only">Porcentaje de descuento mayorista</span>
            <input inputMode="numeric" maxLength={2} value={percent} placeholder="0" disabled={busy} aria-invalid={badPercent}
              onChange={(event) => { setPercent(event.target.value.replace(/\D/g, '')); setMessage(''); }} />
            <span aria-hidden="true">%</span>
          </label>
        </li>
        <li>
          <span className="payment-adjust-name">Venta mayorista desde</span>
          <label className="payment-adjust-value">
            <span className="pos-sr-only">Cantidad mínima de prendas</span>
            <input inputMode="numeric" maxLength={5} value={units} placeholder="—" disabled={busy} aria-invalid={badUnits}
              onChange={(event) => { setUnits(event.target.value.replace(/\D/g, '')); setMessage(''); }} />
            <span>prendas</span>
          </label>
          <small className="payment-adjust-note">Vacío: solo para clientes marcados como mayoristas. Al llegar a esa cantidad, el vendedor también puede dejar al cliente como mayorista.</small>
        </li>
      </ul>
      {badPercent && <p role="alert">El descuento tiene que ser un número entero entre 1 y 50.</p>}
      {badUnits && <p role="alert">La cantidad tiene que ser un número entre 1 y 10000.</p>}
      <button disabled={busy || badPercent || badUnits}>{busy ? 'Guardando…' : 'Guardar'}</button>
    </form>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
