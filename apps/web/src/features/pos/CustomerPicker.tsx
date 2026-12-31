import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, type Customer, type CustomerInput, type CustomerPage } from '../../shared/api/client';
import { currencyLabel, posPrice } from './priceDisplay';
import './customers.css';

const pageSize = 25;

export const readCustomer = (form: HTMLFormElement): CustomerInput => {
  const values = new FormData(form);
  const text = (name: string) => String(values.get(name) ?? '');
  const wholesale = form.elements.namedItem('wholesale');
  return { name: text('name'), phone: text('phone'), email: text('email'), document: text('document'), address: text('address'),
    ...(wholesale instanceof HTMLInputElement ? { wholesale: wholesale.checked } : {}) };
};

/** Saving a customer can be refused only for the wholesale mark: it changes what the customer pays. */
export const customerSaveError = (cause: unknown, fallback: string) => cause instanceof ApiError && cause.status === 403
  ? 'Marcar o desmarcar a un cliente como mayorista lo hacen el dueño y el mostrador.' : cause instanceof Error ? cause.message : fallback;

/** «Mayorista» next to a customer's name. */
export const WholesaleTag = ({ customer }: { customer?: Pick<Customer, 'wholesale'> | null }) =>
  customer?.wholesale ? <span className="customer-wholesale-tag">Mayorista</span> : null;

/** What was searched without results starts the new customer: a name, a mail, a DNI or a phone. */
const seedCustomer = (query: string): Partial<CustomerInput> => {
  const digits = query.replace(/[\s.+()-]/g, '');
  if (query.includes('@')) return { email: query };
  if (/^\d+$/.test(digits)) return digits.length === 7 || digits.length === 8 ? { document: query } : { phone: query };
  return { name: query };
};

/** Name and phone first (what a sale needs), then the optional details. */
export function CustomerFields({ customer }: { customer?: Partial<Customer> }) {
  return <div className="customer-fields">
    <label>Nombre y apellido<input name="name" defaultValue={customer?.name} required maxLength={120} autoComplete="off" /></label>
    <label>Teléfono<input name="phone" defaultValue={customer?.phone} type="tel" maxLength={40} autoComplete="off" /></label>
    <label><span>Mail <small>(opcional)</small></span><input name="email" defaultValue={customer?.email} type="email" maxLength={254} autoComplete="off" /></label>
    <label><span>DNI o CUIT <small>(opcional)</small></span><input name="document" defaultValue={customer?.document} inputMode="numeric" maxLength={20} autoComplete="off"
      pattern="[0-9A-Za-z.\- ]*" title="Solo números, letras, puntos y guiones" /></label>
    <label className="customer-fields-wide"><span>Dirección <small>(opcional)</small></span><input name="address" defaultValue={customer?.address} maxLength={200} autoComplete="off"
      placeholder="Calle, número, piso, localidad" /></label>
    <label className="customer-fields-wide customer-wholesale-field"><input type="checkbox" name="wholesale" defaultChecked={Boolean(customer?.wholesale)} />
      <span><b>Cliente mayorista</b><small>Paga con el descuento mayorista en efectivo. Lo marcan el dueño y el mostrador.</small></span></label>
  </div>;
}

/** The customer's details as a short list; only what was loaded. */
export function CustomerFacts({ customer }: { customer: Customer }) {
  const facts = [['Teléfono', customer.phone], ['Mail', customer.email], ['DNI o CUIT', customer.document], ['Dirección', customer.address]].filter(([, value]) => value);
  if (!facts.length) return <p className="customers-muted">Todavía no tiene datos de contacto. Tocá «Editar cliente» para cargarlos.</p>;
  return <dl className="customer-facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{
    label === 'Mail' ? <a href={'mailto:' + value}>{value}</a> : label === 'Teléfono' ? <a href={'tel:' + value.replace(/[^\d+]/g, '')}>{value}</a> : value}</dd></div>)}</dl>;
}

export function CustomerPicker({ storeId, disabled, selection, onSelect, label = 'Cliente del fiado', directory = false, directoryActive = false, renderAccount }: {
  directory?: boolean; directoryActive?: boolean;
  /** Directory only: the customer's account (fiados, payments, purchases) shown in the profile. */
  renderAccount?: (customer: Customer) => ReactNode;
  storeId: string; disabled: boolean; selection: Customer | null; label?: string; onSelect: (customer: Customer | null) => void;
}) {
  const [result, setResult] = useState<{ page: CustomerPage; query: string; offset: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [profile, setProfile] = useState<Customer | null>(null);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  const directoryCriteria = useRef({ query: '', offset: 0 });
  const searchVersion = useRef(0);
  const profileHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (profile?.id) profileHeading.current?.focus();
  }, [profile?.id]);

  useEffect(() => {
    if (!directoryActive) return;
    let active = true;
    const { query, offset } = directoryCriteria.current;
    const version = searchVersion.current;
    void api.customers(storeId, query, offset, true).then((page) => {
      if (active && searchVersion.current === version) {
        setResult({ page, query, offset });
        setError('');
      }
    }).catch(() => {
      if (active && searchVersion.current === version) setError('No pudimos consultar el directorio de clientes.');
    });
    return () => { active = false; };
  }, [directoryActive, storeId]);

  async function search(query: string, offset = 0) {
    searchVersion.current++;
    if (directory) directoryCriteria.current = { query, offset };
    setBusy(true);
    setError('');
    try {
      const page = await api.customers(storeId, query, offset, directory);
      setResult({ page, query, offset });
    } catch (cause) {
      setResult(null);
      setError(cause instanceof Error ? cause.message : 'No pudimos buscar clientes.');
    } finally {
      setBusy(false);
    }
  }

  const creating = useRef(false);
  /** Outside the directory: the form to add a customer without leaving the sale or the exchange. */
  const [adding, setAdding] = useState<Partial<CustomerInput> | null>(null);
  const addForm = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!adding) return;
    const inputs = Array.from(addForm.current!.querySelectorAll('input'));
    (inputs.find((input) => !input.value) ?? inputs[0])?.focus();
  }, [adding]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating.current || disabled || busy) return;
    creating.current = true;
    const form = event.currentTarget;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const customer = await api.createCustomer(storeId, readCustomer(form));
      if (!directory) onSelect(customer);
      form.reset();
      if (directory) {
        await search(customer.name);
        setNotice('Cliente registrado.');
      }
      else { setResult(null); setAdding(null); }
    } catch (cause) {
      setError(customerSaveError(cause, 'No pudimos registrar el cliente.'));
    } finally {
      creating.current = false;
      setBusy(false);
    }
  }

  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile || busy || disabled) return;
    const form = event.currentTarget;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const customer = await api.updateCustomer(storeId, profile.id, readCustomer(form));
      setProfile(customer);
      setEditing(false);
      await search(result?.query ?? '', result?.offset ?? 0);
      setNotice('Cliente actualizado.');
    } catch (cause) {
      setError(customerSaveError(cause, 'No pudimos actualizar el cliente.'));
    } finally {
      setBusy(false);
    }
  }

  const summaries = new Map(result?.page.summaries?.map((entry) => [entry.customerId, entry]));
  const timezone = result?.page.timezone;
  const date = timezone ? new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeZone: timezone }) : undefined;

  return <fieldset className="inventory-form" disabled={disabled || busy}>
    <legend className={directory ? "pos-sr-only" : undefined}>{label}</legend>
    {selection && <p role="status">Cliente seleccionado: <strong>{selection.name}</strong>{selection.phone && ' · ' + selection.phone}</p>}
    <form aria-label="Buscar clientes" onSubmit={(event) => {
      event.preventDefault();
      setAdding(null);
      void search(String(new FormData(event.currentTarget).get('q')).trim());
    }}>
      <label>Nombre, teléfono, mail o DNI<input name="q" maxLength={120} /></label>
      <button>Buscar clientes</button>
    </form>
    {result && directory && result.page.items.length > 0 && <div className="pu-card customers-table"><div className="pu-table-wrap"><table className="pu-table">
      <thead><tr><th scope="col">Nombre</th><th scope="col">Teléfono</th><th scope="col">Última compra</th>
        <th scope="col" className="num">Saldo pendiente</th><th scope="col"><span className="pos-sr-only">Acciones</span></th></tr></thead>
      <tbody>{result.page.items.map((item) => {
        const summary = summaries.get(item.id);
        return <tr key={item.id}>
          <th scope="row">{item.name} <WholesaleTag customer={item} />{item.document && <small className="customer-doc">DNI {item.document}</small>}</th>
          <td data-label="Teléfono">{item.phone || <span className="customers-muted">Sin teléfono</span>}</td>
          <td data-label="Última compra">{summary?.lastPurchase && date
            ? <time dateTime={summary.lastPurchase}>{date.format(new Date(summary.lastPurchase))}</time> : <span className="customers-muted">Sin compras</span>}</td>
          <td className="num" data-label="Saldo pendiente">{summary?.balances.length
            ? <b>{summary.balances.map(({ currency, amount }) => currencyLabel(currency) + ' ' + posPrice(amount)).join(' · ')}</b>
            : <span className="customers-muted">Sin saldo</span>}</td>
          <td className="pu-cell-actions">
            <button type="button" className="pu-btn" aria-label={'Ver ficha de ' + item.name} onClick={() => {
              setProfile(item);
              setEditing(false);
              setNotice('');
              setError('');
            }}>Ver ficha</button>
            {!renderAccount && <button type="button" className="pu-btn" aria-label={'Ver cuenta de ' + item.name} onClick={() => onSelect(item)}>Ver cuenta</button>}
          </td>
        </tr>; })}</tbody>
    </table></div></div>}
    {result && (result.page.items.length === 0 ? <p role="status">No hay clientes para esa búsqueda.</p> : !directory &&
      <ul className="catalog-items">{result.page.items.map((item) => <li key={item.id}>
        <button type="button" className="catalog-link" onClick={() => onSelect(item)}>
          {item.name}{item.phone && ' · ' + item.phone} <WholesaleTag customer={item} />
        </button>
      </li>)}</ul>)}
    {result && (result.offset > 0 || result.page.hasMore) && <nav className="actions" aria-label="Páginas de clientes">
      <button type="button" disabled={result.offset === 0} onClick={() => void search(result.query, result.offset - pageSize)}>Anterior</button>
      <button type="button" disabled={!result.page.hasMore} onClick={() => void search(result.query, result.offset + pageSize)}>Siguiente</button>
    </nav>}
    {directory && profile && <section className="feature-panel customer-profile" aria-label="Ficha de cliente">
      <h3 tabIndex={-1} ref={profileHeading}>{profile.name} <WholesaleTag customer={profile} /></h3>
      {editing ? <form aria-label="Editar cliente" onSubmit={(event) => void update(event)}>
        <CustomerFields customer={profile} />
        <div className="actions">
          <button>Guardar cambios</button>
          <button type="button" className="button-secondary" onClick={() => { setEditing(false); setError(''); }}>Cancelar</button>
        </div>
      </form> : <>
        <CustomerFacts customer={profile} />
        <div className="actions">
          <button type="button" className="button-secondary" onClick={() => setEditing(true)}>Editar cliente</button>
          {!renderAccount && <button type="button" className="button-secondary" onClick={() => onSelect(profile)}>Ver cuenta corriente</button>}
          <button type="button" className="button-secondary" onClick={() => setProfile(null)}>Cerrar ficha</button>
        </div>
        {renderAccount?.(profile)}
      </>}
    </section>}
    {!directory && (adding ? <form ref={addForm} aria-label="Nuevo cliente" className="inventory-form customer-add" onSubmit={(event) => void create(event)}>
      <b>Nuevo cliente</b>
      <CustomerFields customer={adding} />
      <div className="actions">
        <button>Agregar y elegir</button>
        <button type="button" className="button-secondary" onClick={() => { setAdding(null); setError(''); }}>Cancelar</button>
      </div>
    </form> : <button type="button" className="button-secondary customer-add-open"
      onClick={() => { setError(''); setAdding(result && !result.page.items.length ? seedCustomer(result.query) : {}); }}>
      {result?.query && !result.page.items.length ? '＋ Agregar «' + result.query + '» como cliente nuevo' : '＋ Agregar cliente nuevo'}</button>)}
    {directory && <details className="catalog-classifications">
      <summary>Nuevo cliente</summary>
      <form aria-label="Nuevo cliente" className="inventory-form" onSubmit={(event) => void create(event)}>
        <CustomerFields />
        <button>Registrar cliente</button>
      </form>
    </details>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}
