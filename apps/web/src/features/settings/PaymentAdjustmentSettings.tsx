import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type SalePaymentMethod } from '../../shared/api/client';
import { paymentLabels, paymentMethods } from '../pos/SalePayments';
import './payment-adjustments.css';

type Row = { mode: 'none' | 'discount' | 'surcharge'; value: string };

const toRow = (percent = 0): Row => percent === 0 ? { mode: 'none', value: '' }
  : { mode: percent < 0 ? 'discount' : 'surcharge', value: String(Math.abs(percent)) };

/** Discount or surcharge applied to the whole cart when a sale is paid with a single method. */
export function PaymentAdjustmentSettings() {
  const [rows, setRows] = useState<Record<SalePaymentMethod, Row> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    void api.paymentAdjustments().then((data) => {
      if (current) setRows(Object.fromEntries(paymentMethods.map((method) => [method, toRow(data[method])])) as Record<SalePaymentMethod, Row>);
    }).catch(() => { if (current) setError('No pudimos leer los descuentos y recargos por medio de pago.'); });
    return () => { current = false; };
  }, []);

  const invalid = rows ? paymentMethods.filter((method) => rows[method].mode !== 'none' &&
    !(/^\d{1,2}$/.test(rows[method].value) && Number(rows[method].value) >= 1 && Number(rows[method].value) <= 50)) : [];

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!rows || busy || invalid.length) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const payload = Object.fromEntries(paymentMethods.map((method) => {
        const row = rows[method];
        return [method, row.mode === 'none' ? 0 : (row.mode === 'discount' ? -1 : 1) * Number(row.value)];
      }));
      const saved = await api.savePaymentAdjustments(payload);
      setRows(Object.fromEntries(paymentMethods.map((method) => [method, toRow(saved[method])])) as Record<SalePaymentMethod, Row>);
      setMessage('Guardado. Se aplica en las próximas ventas pagadas con un solo medio.');
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 403 ? 'Solo quien administra precios puede cambiar este ajuste.'
        : cause instanceof Error ? cause.message : 'No pudimos guardar el ajuste.');
    } finally {
      setBusy(false);
    }
  }

  const update = (method: SalePaymentMethod, change: Partial<Row>) => {
    setRows((current) => current && { ...current, [method]: { ...current[method], ...change } });
    setMessage('');
  };

  return <section className="label-settings-card payment-adjust-card" aria-labelledby="payment-adjust-title">
    <h3 id="payment-adjust-title">Descuentos y recargos por medio de pago</h3>
    <p className="payment-adjust-help">Se aplican a <b>toda la venta</b> cuando se cobra con un solo medio. Ej.: efectivo −10 %, tarjeta de crédito +15 %.
      En el carrito se pueden cambiar a mano para una venta puntual.</p>
    {!rows && !error && <p role="status">Cargando…</p>}
    {rows && <form onSubmit={(event) => void save(event)}>
      <ul className="payment-adjust-rows">{paymentMethods.map((method) => {
        const row = rows[method];
        const bad = invalid.includes(method);
        return <li key={method}>
          <span className="payment-adjust-name">{paymentLabels[method]}</span>
          <div className="payment-adjust-mode" role="group" aria-label={'Ajuste de ' + paymentLabels[method]}>
            {(['none', 'discount', 'surcharge'] as const).map((mode) => <button key={mode} type="button" aria-pressed={row.mode === mode} disabled={busy}
              onClick={() => update(method, { mode, value: mode === 'none' ? '' : row.value })}>
              {mode === 'none' ? 'Nada' : mode === 'discount' ? 'Descuento' : 'Recargo'}</button>)}
          </div>
          {row.mode !== 'none' && <label className="payment-adjust-value">
            <span className="pos-sr-only">Porcentaje de {paymentLabels[method]}</span>
            <input inputMode="numeric" maxLength={2} value={row.value} placeholder="10" disabled={busy} aria-invalid={bad}
              onChange={(event) => update(method, { value: event.target.value.replace(/\D/g, '') })} />
            <span aria-hidden="true">%</span>
          </label>}
        </li>;
      })}</ul>
      {invalid.length > 0 && <p role="alert">Cada porcentaje tiene que ser un número entero entre 1 y 50.</p>}
      <button disabled={busy || invalid.length > 0}>{busy ? 'Guardando…' : 'Guardar'}</button>
    </form>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
