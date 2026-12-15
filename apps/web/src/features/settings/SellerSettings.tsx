import { useEffect, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { api, type Seller } from '../../shared/api/client';
import './ai-key.css';
import './sellers.css';

/** «10.00» → «10», «7.50» → «7,5». */
function shortPercent(value: string) {
  return String(Number(value)).replace('.', ',');
}

/** Configuración → Vendedores. Names only: the shop computer stays signed in and each sale says who sold it. */
export function SellerSettings() {
  const [sellers, setSellers] = useState<Seller[] | null>(null);
  const [defaultPercent, setDefaultPercent] = useState('');
  const [percentDraft, setPercentDraft] = useState('');
  const [commission, setCommission] = useState<{ id: string; value: string } | null>(null);
  const [hidden, setHidden] = useState(false);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [retire, setRetire] = useState<Seller | null>(null);

  useEffect(() => {
    let current = true;
    void api.sellers().then((list) => {
      if (!current) return;
      if (!list.canManage) setHidden(true);
      else {
        setSellers(list.items);
        setDefaultPercent(list.defaultCommissionPercent ?? '0');
        setPercentDraft(shortPercent(list.defaultCommissionPercent ?? '0'));
      }
    }).catch(() => { if (current) setError('No pudimos leer los vendedores.'); });
    return () => { current = false; };
  }, []);

  async function saveDefault(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const saved = await api.setSellerCommission(percentDraft);
      setDefaultPercent(saved.percent);
      setPercentDraft(shortPercent(saved.percent));
      setMessage('Comisión general: ' + shortPercent(saved.percent) + ' %. Se usa para todos los que no tienen una propia.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos guardar la comisión.');
    } finally {
      setBusy(false);
    }
  }

  async function saveOwn(event: FormEvent) {
    event.preventDefault();
    if (!commission) return;
    const value = commission.value.trim();
    if (await run(() => api.updateSeller(commission.id, { commissionPercent: value === '' ? null : value }),
      value === '' ? 'Ahora usa la comisión general.' : 'Comisión propia guardada.')) setCommission(null);
  }

  async function run(action: () => Promise<Seller>, done: string) {
    if (busy) return false;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action();
      setSellers((await api.sellers()).items);
      setMessage(done);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos guardar el cambio.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    const clean = name.trim();
    if (clean && await run(() => api.createSeller(clean), clean + ' ya aparece en Vender.')) setName('');
  }

  async function rename(event: FormEvent) {
    event.preventDefault();
    if (editing && await run(() => api.updateSeller(editing.id, { name: editing.name }), 'Nombre actualizado. Las ventas anteriores conservan el nombre con el que se hicieron.')) setEditing(null);
  }

  if (hidden) return null;
  const active = sellers?.filter((item) => item.status === 'active') ?? [];
  const inactive = sellers?.filter((item) => item.status === 'inactive') ?? [];

  return <section className="label-settings-card ai-key-card seller-card" aria-labelledby="sellers-title">
    <ConfirmDialog open={!!retire} danger title={'¿Estás seguro de dar de baja a ' + (retire?.name ?? '') + '?'} confirmLabel="Sí, dar de baja" busy={busy}
      onCancel={() => setRetire(null)} onConfirm={() => { const seller = retire; if (!seller) return; setRetire(null);
        void run(() => api.updateSeller(seller.id, { status: 'inactive' }), seller.name + ' ya no aparece en Vender. Sus ventas quedan en el historial.'); }}>
      <p>Deja de aparecer en Vender. Sus ventas y comisiones quedan en el historial, y se puede reactivar cuando quieras.</p>
    </ConfirmDialog>
    <h3 id="sellers-title">Vendedores</h3>
    {sellers && !active.length && <p className="ai-key-state" role="status">Sin vendedores: las ventas no piden vendedor.</p>}
    {active.length > 0 && <ul className="seller-list" aria-label="Vendedores activos">{active.map((seller) => <li key={seller.id}>
      {editing?.id === seller.id ? <form className="seller-rename" onSubmit={(event) => void rename(event)}>
        <input aria-label={'Nuevo nombre de ' + seller.name} value={editing.name} maxLength={40} autoFocus disabled={busy}
          onChange={(event) => setEditing({ id: seller.id, name: event.target.value })} />
        <button type="submit" disabled={busy || !editing.name.trim()}>Guardar</button>
        <button type="button" className="button-secondary" disabled={busy} onClick={() => setEditing(null)}>Cancelar</button>
      </form> : commission?.id === seller.id ? <form className="seller-rename" onSubmit={(event) => void saveOwn(event)}>
        <strong>{seller.name}</strong>
        <label className="seller-percent">Comisión propia
          <span><input inputMode="decimal" value={commission.value} maxLength={6} autoFocus disabled={busy} placeholder={shortPercent(defaultPercent)}
            onChange={(event) => setCommission({ id: seller.id, value: event.target.value })} /> %</span></label>
        <button type="submit" disabled={busy}>Guardar</button>
        <button type="button" className="button-secondary" disabled={busy} onClick={() => setCommission(null)}>Cancelar</button>
        <small>Vacío = usa la general ({shortPercent(defaultPercent)} %).</small>
      </form> : <>
        <strong>{seller.name}</strong>
        <button type="button" className="seller-commission" disabled={busy} title="Cambiar la comisión de este vendedor"
          onClick={() => setCommission({ id: seller.id, value: seller.commissionPercent ? shortPercent(seller.commissionPercent) : '' })}>
          {seller.commissionPercent ? shortPercent(seller.commissionPercent) + ' % propia' : shortPercent(defaultPercent) + ' % general'}</button>
        <button type="button" className="button-secondary" disabled={busy} onClick={() => setEditing({ id: seller.id, name: seller.name })}>Cambiar nombre</button>
        <button type="button" className="button-secondary" disabled={busy} onClick={() => setRetire(seller)}>Dar de baja</button>
      </>}
    </li>)}</ul>}
    {sellers && <form className="seller-default" onSubmit={(event) => void saveDefault(event)}>
      <label>Comisión general
        <span><input inputMode="decimal" value={percentDraft} maxLength={6} disabled={busy} onChange={(event) => setPercentDraft(event.target.value)} /> %</span>
      </label>
      <button type="submit" disabled={busy || percentDraft.trim() === shortPercent(defaultPercent)}>Guardar</button>
      <small>Sobre el precio del ticket. Para darle a alguien otro porcentaje, tocá su comisión en la lista. El detalle y los pagos están en Reportes › Vendedores.</small>
    </form>}
    {sellers && <form className="seller-add" onSubmit={(event) => void add(event)}>
      <label>Nuevo vendedor
        <input value={name} maxLength={40} placeholder="Nombre, por ejemplo Juan" disabled={busy} onChange={(event) => setName(event.target.value)} />
      </label>
      <button type="submit" disabled={busy || !name.trim()}>Agregar</button>
    </form>}
    {inactive.length > 0 && <details className="seller-inactive">
      <summary>Dados de baja ({inactive.length})</summary>
      <ul>{inactive.map((seller) => <li key={seller.id}><span>{seller.name}</span>
        <button type="button" className="button-secondary" disabled={busy} onClick={() => void run(() => api.updateSeller(seller.id, { status: 'active' }),
          seller.name + ' vuelve a aparecer en Vender.')}>Reactivar</button></li>)}</ul>
    </details>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
