import { HeadSlot } from '../../shared/ui/HeadSlot';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type CashRegisters, type Customer, type CustomerCredit, type Receivable, type SalePaymentMethod } from '../../shared/api/client';
import { decimalInput, decimalText, minorUnits } from '../../shared/lib/decimal';
import { CustomerAccount } from './CustomerAccount';
import { CustomerFacts, CustomerFields, WholesaleTag, customerSaveError, readCustomer } from './CustomerPicker';
import { CustomerCreditPanel } from './CustomerCreditPanel';
import { paymentLabels, paymentMethods } from './SalePayments';
import { currencyLabel, posPrice } from './priceDisplay';

type Row = { id: string; name: string; phone: string; owes: string; credit?: string; customer?: Customer };
type Shared = {
  storeId: string; registers: CashRegisters; revision: number; disabled: boolean; ticketBusy: boolean;
  onTicket: (id: string, opener: HTMLButtonElement) => void; onPending: (locked: boolean) => void; onCollected: () => void;
};

const money = (currency: string, cents: bigint) => currencyLabel(currency) + ' ' + posPrice(decimalText(cents)).replace(/,00$/, '');
const initials = (name: string) => name.trim().split(/\s+/).map((word) => word[0] ?? '').join('').slice(0, 2).toUpperCase();

/** Clientes: who they are on the left, the chosen one (with what they owe and a way to pay it) on the right. */
export function CustomersDirectory({ active, ...shared }: Shared & { active: boolean }) {
  const { storeId, registers, revision, disabled } = shared;
  const [filter, setFilter] = useState<'all' | 'owe'>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [list, setList] = useState<{ key: string; rows?: Row[]; hasMore?: boolean; error?: string } | null>(null);
  const [selected, setSelected] = useState<{ id: string; name: string; customer?: Customer } | null>(null);
  const [adding, setAdding] = useState(false);
  const [locked, setLocked] = useState(false);
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const detail = useRef<HTMLElement>(null);
  const key = JSON.stringify([storeId, filter, query, offset, reload, revision]);
  const current = list?.key === key ? list : null;

  // «Ver quiénes» from Inicio lands here showing only who owes.
  useEffect(() => {
    if (active && /[?&]deben=1/.test(window.location.hash)) {
      setFilter('owe');
      setSelected(null);
      window.history.replaceState(window.history.state, '', window.location.hash.replace(/[?&]deben=1/, ''));
    }
  }, [active]);

  useEffect(() => {
    const handle = window.setTimeout(() => { setQuery(search.trim()); setOffset(0); }, 280);
    return () => window.clearTimeout(handle);
  }, [search]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    const load = filter === 'all'
      ? api.customers(storeId, query, offset, true).then((page) => {
        const balances = new Map(page.summaries?.map((entry) => [entry.customerId, entry.balances]));
        return { hasMore: page.hasMore, rows: page.items.map((customer): Row => ({ id: customer.id, name: customer.name, phone: customer.phone, customer,
          credit: customer.storeCredit && minorUnits(customer.storeCredit) > 0n ? money(registers.currency, minorUnits(customer.storeCredit)) : '',
          owes: (balances.get(customer.id) ?? []).filter((entry) => minorUnits(entry.amount) > 0n).map((entry) => money(entry.currency, minorUnits(entry.amount))).join(' · ') })) };
      })
      : api.receivables(storeId, { status: 'pending', query }, offset).then((page) => {
        const people = new Map<string, { name: string; totals: Map<string, bigint> }>();
        for (const item of page.items) {
          const person = people.get(item.customerId) ?? { name: item.customerName, totals: new Map() };
          person.totals.set(item.currency, (person.totals.get(item.currency) ?? 0n) + minorUnits(item.outstandingAmount));
          people.set(item.customerId, person);
        }
        return { hasMore: page.hasMore, rows: [...people].map(([id, person]): Row => ({ id, name: person.name, phone: '',
          owes: [...person.totals].map(([currency, cents]) => money(currency, cents)).join(' · ') })) };
      });
    void load.then((result) => { if (live) setList({ key, ...result }); })
      .catch((cause: unknown) => { if (live) setList({ key, error: cause instanceof Error ? cause.message : 'No pudimos cargar los clientes.' }); });
    return () => { live = false; };
  }, [active, filter, key, offset, query, registers.currency, storeId]);

  // Open the first customer so the right side never sits empty on a wide screen.
  const rows = current?.rows;
  // Side by side or stacked depends on the room the menu leaves (see customers.css), so ask the layout itself.
  const root = useRef<HTMLDivElement>(null);
  const stacked = () => root.current ? getComputedStyle(root.current).gridTemplateColumns.trim().split(/\s+/).length < 2 : window.matchMedia('(max-width: 900px)').matches;
  useEffect(() => {
    if (!selected && !adding && rows?.length && !stacked()) setSelected({ id: rows[0].id, name: rows[0].name, customer: rows[0].customer });
  }, [rows, selected, adding]);

  function pick(row: Row) {
    setAdding(false);
    setSelected({ id: row.id, name: row.name, customer: row.customer });
    if (stacked()) requestAnimationFrame(() => detail.current?.scrollIntoView({ behavior: 'smooth' }));
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFormError('');
    try {
      const customer = await api.createCustomer(storeId, readCustomer(event.currentTarget));
      setAdding(false);
      setFilter('all');
      setSearch('');
      setReload((value) => value + 1);
      setSelected({ id: customer.id, name: customer.name, customer });
    } catch (cause) {
      setFormError(customerSaveError(cause, 'No pudimos guardar el cliente.'));
    } finally {
      setBusy(false);
    }
  }

  return <div className="cd" ref={root}>
    <section className="cd-side" aria-label="Lista de clientes">
      <div className="cd-side-head">
        <label className="cd-search"><span className="pos-sr-only">Buscar cliente</span>
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Nombre, teléfono o DNI" disabled={locked} /></label>
        <HeadSlot id="workspace-head-actions" show={active}><button type="button" className="cd-new" disabled={locked || disabled} onClick={() => { setAdding(true); setSelected(null); setFormError(''); }}>+ Cliente nuevo</button></HeadSlot>
      </div>
      <div className="cd-chips" role="group" aria-label="Qué clientes ver">
        {([['all', 'Todos'], ['owe', 'Te deben']] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} disabled={locked}
          onClick={() => { setFilter(value); setOffset(0); setSelected(null); }}>{label}</button>)}
      </div>
      {active && !current && <p className="cd-muted" role="status">Buscando…</p>}
      {current?.error && <p role="alert">{current.error} <button type="button" className="cd-link" onClick={() => setReload((value) => value + 1)}>Probar de nuevo</button></p>}
      {current?.rows && (current.rows.length === 0
        ? <p className="cd-empty">{query ? 'Nadie con ese nombre.' : filter === 'owe' ? 'Nadie te debe. ✓' : 'Todavía no cargaste clientes.'}</p>
        : <ul className="cd-list">{current.rows.map((row) => <li key={row.id}>
          <button type="button" aria-current={selected?.id === row.id || undefined} disabled={locked && selected?.id !== row.id} onClick={() => pick(row)}>
            <span className="cd-avatar" aria-hidden="true">{initials(row.name)}</span>
            <span className="cd-who"><b>{row.name}</b>{row.phone && <small>{row.phone}</small>}<WholesaleTag customer={row.customer} /></span>
            {row.owes && <span className="cd-owes">Debe {row.owes}</span>}
            {row.credit && <span className="cd-owes cd-credit">A favor {row.credit}</span>}
          </button>
        </li>)}</ul>)}
      {current?.rows && (offset > 0 || current.hasMore) && <nav className="cd-pager" aria-label="Páginas de clientes">
        <button type="button" className="cd-link" disabled={offset === 0 || locked} onClick={() => setOffset(Math.max(0, offset - 25))}>← Anteriores</button>
        <button type="button" className="cd-link" disabled={!current.hasMore || locked} onClick={() => setOffset(offset + 25)}>Siguientes →</button>
      </nav>}
    </section>
    <section className="cd-main" ref={detail} aria-label="Ficha del cliente">
      {adding ? <form className="cd-card" aria-label="Cliente nuevo" onSubmit={(event) => void create(event)}>
        <h2>Cliente nuevo</h2>
        <fieldset disabled={busy}><CustomerFields /></fieldset>
        {formError && <p role="alert">{formError}</p>}
        <div className="cd-actions"><button disabled={busy}>{busy ? 'Guardando…' : 'Guardar cliente'}</button>
          <button type="button" className="cd-link" onClick={() => setAdding(false)}>Cancelar</button></div>
      </form>
        : selected ? <CustomerCard key={selected.id} refresh={reload} person={selected} {...shared}
          onPending={(value) => { setLocked(value); shared.onPending(value); }}
          onSaved={(customer) => { setSelected({ id: customer.id, name: customer.name, customer }); setReload((value) => value + 1); }}
          onCollected={() => { setReload((value) => value + 1); shared.onCollected(); }} />
          : <p className="cd-card cd-muted">Elegí un cliente para ver su ficha.</p>}
    </section>
  </div>;
}

function CustomerCard({ person, refresh, storeId, registers, revision, disabled, ticketBusy, onTicket, onPending, onCollected, onSaved }: Shared & {
  person: { id: string; name: string; customer?: Customer }; refresh: number; onSaved: (customer: Customer) => void;
}) {
  const [customer, setCustomer] = useState<Customer | null>(person.customer ?? null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [paid, setPaid] = useState('');
  const [credit, setCredit] = useState<CustomerCredit | null>(null);
  const [creditError, setCreditError] = useState('');

  useEffect(() => {
    let live = true;
    void api.customerCredit(storeId, person.id).then((found) => { if (live) { setCredit(found); setCreditError(''); } })
      .catch((cause: unknown) => { if (live) setCreditError(cause instanceof Error ? cause.message : 'No pudimos ver el saldo a favor.'); });
    return () => { live = false; };
  }, [storeId, person.id, refresh, revision]);

  useEffect(() => {
    if (person.customer) return;
    let live = true;
    void api.customers(storeId, person.name, 0).then((page) => {
      if (live) setCustomer(page.items.find((item) => item.id === person.id) ?? { id: person.id, name: person.name, phone: '', email: '', address: '', document: '' });
    }).catch(() => { if (live) setCustomer({ id: person.id, name: person.name, phone: '', email: '', address: '', document: '' }); });
    return () => { live = false; };
  }, [person, storeId]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!customer || busy) return;
    setBusy(true);
    setError('');
    try {
      const updated = await api.updateCustomer(storeId, customer.id, readCustomer(event.currentTarget));
      setEditing(false);
      onSaved(updated);
    } catch (cause) {
      setError(customerSaveError(cause, 'No pudimos guardar los cambios.'));
    } finally {
      setBusy(false);
    }
  }

  const phone = customer?.phone.replace(/[^\d]/g, '') ?? '';
  return <div className="cd-card">
    <header className="cd-card-head">
      <div><h2>{person.name} <WholesaleTag customer={customer} /></h2>{customer?.phone && <span className="cd-muted">{customer.phone}</span>}</div>
      <div className="cd-actions">
        {phone.length >= 8 && <a className="cd-ghost" href={'https://wa.me/' + (phone.startsWith('54') ? phone : '54' + phone)} target="_blank" rel="noreferrer">Escribir por WhatsApp</a>}
        {customer && !editing && <button type="button" className="cd-ghost" disabled={disabled} onClick={() => setEditing(true)}>Editar datos</button>}
      </div>
    </header>
    {editing && customer ? <form aria-label="Editar cliente" onSubmit={(event) => void save(event)}>
      <fieldset disabled={busy}><CustomerFields customer={customer} /></fieldset>
      {error && <p role="alert">{error}</p>}
      <div className="cd-actions"><button disabled={busy}>{busy ? 'Guardando…' : 'Guardar cambios'}</button>
        <button type="button" className="cd-link" onClick={() => { setEditing(false); setError(''); }}>Cancelar</button></div>
    </form> : customer && (customer.email || customer.document || customer.address) ? <CustomerFacts customer={{ ...customer, phone: '' }} /> : null}
    {paid && <p className="cd-note ok" role="status"><b>{paid}</b></p>}
    {creditError && <p role="alert">{creditError}</p>}
    {credit && <CustomerCreditPanel customerId={person.id} storeId={storeId} timezone={registers.timezone} credit={credit} disabled={disabled} onPending={onPending}
      onChanged={(found) => { setCredit(found); onCollected(); }} />}
    <CustomerPayment credit={credit ? minorUnits(credit.balance) : 0n} key={revision + ':' + refresh} customerId={person.id} storeId={storeId} registers={registers} disabled={disabled} onPending={onPending}
      onPaid={(text) => { setPaid(text); onCollected(); }} onStart={() => setPaid('')} />
    <CustomerAccount customer={customer ?? { id: person.id, name: person.name, phone: '', email: '', address: '', document: '' }} storeId={storeId} registers={registers}
      revision={revision + refresh} disabled={disabled} ticketBusy={ticketBusy} onTicket={onTicket} onPending={onPending} onCollected={onCollected} compact />
  </div>;
}

type Step = { receivable: Receivable; amount: string; key: string; done: boolean };

/** «¿Cuánto paga hoy?»: one payment spread over the customer's fiados, oldest first. */
function CustomerPayment({ credit, customerId, storeId, registers, disabled, onPending, onPaid, onStart }: {
  /** Balance in favour, offered as one more way to pay. */
  credit: bigint; customerId: string; storeId: string; registers: CashRegisters; disabled: boolean; onPending: (locked: boolean) => void; onPaid: (text: string) => void; onStart: () => void;
}) {
  const [debts, setDebts] = useState<Receivable[] | null>(null);
  const [error, setError] = useState('');
  const [choice, setChoice] = useState<'all' | 'other'>('all');
  const [other, setOther] = useState('');
  const [method, setMethod] = useState<SalePaymentMethod>('cash');
  const sessions = registers.items.filter((register) => register.openSessionId);
  const [session, setSession] = useState(sessions[0]?.openSessionId ?? '');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const plan = useRef<Step[] | null>(null);

  useEffect(() => {
    let live = true;
    void api.receivables(storeId, { status: 'pending', query: '', customerId }, 0)
      .then((page) => { if (live) setDebts([...page.items].sort((a, b) => a.createdAt.localeCompare(b.createdAt))); })
      .catch((cause: unknown) => { if (live) setError(cause instanceof Error ? cause.message : 'No pudimos ver lo que debe.'); });
    return () => { live = false; };
  }, [customerId, storeId]);

  if (!debts) return error ? <p role="alert">{error}</p> : <p className="cd-muted" role="status">Viendo si debe algo…</p>;
  const currency = debts[0]?.currency ?? registers.currency;
  const owed = debts.filter((item) => item.currency === currency);
  const total = owed.reduce((sum, item) => sum + minorUnits(item.outstandingAmount), 0n);
  if (total === 0n) return <p className="cd-note ok">No te debe nada.</p>;
  let amount = total;
  let amountError = '';
  if (choice === 'other') {
    try { amount = other.trim() ? minorUnits(decimalInput(other)) : 0n; } catch { amount = 0n; amountError = 'Escribí un monto válido.'; }
    if (amount > total) amountError = 'Es más de lo que debe.';
  }
  if (!amountError && method === 'store_credit' && amount > credit) amountError = 'Tiene ' + money(currency, credit) + ' a favor: poné ese monto o menos en «Otro monto».';
  const ready = !amountError && amount > 0n && amount <= total && Boolean(session) && !disabled;

  async function run(steps: Step[]) {
    setBusy(true);
    setError('');
    onPending(true);
    try {
      for (const step of steps) {
        if (step.done) continue;
        await api.addReceivablePayment(step.receivable.id, { storeId, cashSessionId: session, method, amount: step.amount }, step.key);
        step.done = true;
      }
      const paidCents = steps.reduce((sum, step) => sum + minorUnits(step.amount), 0n);
      plan.current = null;
      setUncertain(false);
      setOther('');
      setChoice('all');
      onPending(false);
      onPaid('Listo: anotaste el pago de ' + money(currency, paidCents) + '. ' + (paidCents === total ? 'Ya no debe nada.' : 'Le queda debiendo ' + money(currency, total - paidCents) + '.'));
    } catch (cause) {
      const ambiguous = !(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500;
      setUncertain(ambiguous);
      if (ambiguous) setError('No sabemos si el pago se anotó (se cortó la conexión). Tocá «Comprobar y terminar» para revisarlo sin anotarlo dos veces.');
      else {
        plan.current = null;
        setError(cause.message + (steps.some((step) => step.done) ? ' Una parte del pago ya quedó anotada: revisá el detalle de abajo.' : ''));
        onPending(false);
        if (steps.some((step) => step.done)) onPaid('Se anotó una parte del pago.');
      }
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy || plan.current) return;
    let left = amount;
    const steps: Step[] = [];
    for (const item of owed) {
      if (left === 0n) break;
      const part = minorUnits(item.outstandingAmount) < left ? minorUnits(item.outstandingAmount) : left;
      if (part > 0n) steps.push({ receivable: item, amount: decimalText(part), key: crypto.randomUUID(), done: false });
      left -= part;
    }
    plan.current = steps;
    onStart();
    void run(steps);
  }

  const locked = busy || uncertain;
  return <form className="cd-pay" aria-label="Anotar un pago" onSubmit={submit}>
    <div className="cd-note bad cd-owe-line"><span>Te debe</span><b>{money(currency, total)}</b></div>
    <h3>¿Cuánto paga hoy?</h3>
    <div className="cd-pills" role="group" aria-label="Cuánto paga">
      <button type="button" aria-pressed={choice === 'all'} disabled={locked} onClick={() => setChoice('all')}>Todo · {money(currency, total)}</button>
      <button type="button" aria-pressed={choice === 'other'} disabled={locked} onClick={() => setChoice('other')}>Otro monto</button>
    </div>
    {choice === 'other' && <label className="cd-money"><span>$</span><input inputMode="decimal" autoFocus value={other} disabled={locked} aria-label="Monto que paga"
      onChange={(event) => setOther(event.target.value)} placeholder="0" /></label>}
    {amountError && <p className="cd-warn">{amountError}</p>}
    <div className="cd-pills" role="group" aria-label="Cómo paga">
      {[...paymentMethods, ...(credit > 0n ? ['store_credit' as const] : [])].map((value) => <button key={value} type="button" aria-pressed={method === value} disabled={locked} onClick={() => setMethod(value)}>{paymentLabels[value]}</button>)}
    </div>
    {sessions.length > 1 && <label className="cd-select">Caja<select value={session} disabled={locked} onChange={(event) => setSession(event.target.value)}>
      {sessions.map((register) => <option key={register.id} value={register.openSessionId ?? ''}>{register.name}</option>)}</select></label>}
    {sessions.length === 0 && <p className="cd-warn">Para anotar un pago, primero abrí la caja.</p>}
    {!amountError && amount > 0n && <p>Después de este pago le queda debiendo <b>{money(currency, total - amount)}</b>.</p>}
    {error && <p role="alert" className="cd-warn">{error}</p>}
    {uncertain ? <button type="button" className="cd-primary" disabled={busy} onClick={() => { if (plan.current) void run(plan.current); }}>{busy ? 'Comprobando…' : 'Comprobar y terminar el pago'}</button>
      : <button className="cd-primary" disabled={!ready || busy}>{busy ? 'Anotando…' : 'Anotar pago de ' + money(currency, amount)}</button>}
  </form>;
}
