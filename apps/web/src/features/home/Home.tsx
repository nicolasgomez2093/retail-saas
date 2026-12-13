import { useEffect, useState } from 'react';
import { routeHref, type Destination } from '../../app/routes';
import { MenuIcon } from '../../app/Navigation';
import { api, ApiError, type Store } from '../../shared/api/client';
import { currencyLabel, posPrice } from '../pos/priceDisplay';
import { loadSalesWindow } from '../reports/salesWindow';
import './home.css';

type ReadState<T> = { status: 'loading' | 'denied' } | { status: 'error'; message: string } | { status: 'ready'; data: T };

function useRead<T>(storeId: string, load: (storeId: string) => Promise<T>) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ attempt: number; storeId: string; state: ReadState<T> }>();
  const state: ReadState<T> = result?.attempt === attempt && result.storeId === storeId
    ? result.state : { status: 'loading' };

  useEffect(() => {
    let active = true;
    function save(state: ReadState<T>) {
      if (active) setResult({ attempt, storeId, state });
    }
    void load(storeId).then((data) => save({ status: 'ready', data })).catch((cause: unknown) => {
      const status = cause instanceof ApiError ? cause.status : undefined;
      if (status === 403) save({ status: 'denied' });
      else save({ status: 'error', message: status === 401 ? 'Volvé a iniciar sesión.' : status === 0 ? 'Sin conexión.' : 'No pudimos cargar este dato.' });
    });
    return () => { active = false; };
  }, [attempt, load, storeId]);

  return { state, retry: () => setAttempt((value) => value + 1) };
}

const money = (value: string, currency: string) => currencyLabel(currency) + ' ' + posPrice(value).replace(/,00$/, '');
const plural = (count: number, one: string, many: string) => count + ' ' + (count === 1 ? one : many);

const loadToday = (store: string) => loadSalesWindow(store, 1);
const loadCredit = (store: string) => api.receivables(store, { status: 'pending', query: '' }, 0);
const loadPurchases = (store: string) => api.purchaseOrders(store, 0, { status: 'pending', query: '', fromDate: '', toDate: '' });
const loadReservations = (store: string) => api.reservations(store, 'ACTIVE', 0);

/** The open till (if any) with what should be in the drawer. */
async function loadCash(store: string) {
  const registers = await api.cashRegisters(store);
  const open = registers.items.find((item) => item.openSessionId);
  const session = open?.openSessionId ? await api.cashSession(store, open.openSessionId).catch(() => null) : null;
  return { registers, open, session };
}

async function loadStock(store: string) {
  const [{ items: locations, canManage }, { items }] = await Promise.all([
    api.locations(store), api.stockBalances(store, '', true),
  ]);
  const knownLocations = new Set(locations.map((location) => location.id));
  const alerts = items.filter((row) => row.active && row.lowStock && row.minimum !== null && knownLocations.has(row.locationId));
  const affectedLocations = [...new Set(alerts.map((row) => row.locationId))];
  const params = new URLSearchParams({ bajo: '1' });
  if (affectedLocations.length) params.set('ubicacion', affectedLocations[0]);
  return {
    href: '#/inventario/existencias?' + params,
    count: new Set(alerts.map((row) => row.variantId)).size,
    example: alerts[0] ? alerts[0].product + ' (' + alerts[0].sku + '), quedan ' + alerts[0].available : '',
    missingSellable: canManage && !locations.some((location) => location.isSellable),
  };
}

type Todo = { key: string; icon: Destination | 'calendar'; tone: 'warn' | 'info' | 'bad' | 'violet'; title: string; detail: string; href: string; action: string };

function Dashboard({ branch, cart }: { branch: Store; cart?: { units: number; total: string } }) {
  const sales = useRead(branch.id, loadToday);
  const cash = useRead(branch.id, loadCash);
  const fiados = useRead(branch.id, loadCredit);
  const stock = useRead(branch.id, loadStock);
  const purchases = useRead(branch.id, loadPurchases);
  const reservations = useRead(branch.id, loadReservations);
  const hours = cash.state.status === 'ready' ? new Intl.DateTimeFormat('es-AR', { timeZone: cash.state.data.registers.timezone, hour: '2-digit', minute: '2-digit' }) : null;

  const todos: Todo[] = [];
  if (cart && cart.units > 0) todos.push({ key: 'cart', icon: 'vender', tone: 'info', title: 'Tenés una venta a medio hacer', detail: plural(cart.units, 'prenda', 'prendas') + ' · ' + cart.total, href: routeHref('vender'), action: 'Seguir' });
  if (cash.state.status === 'ready' && !cash.state.data.open) todos.push({ key: 'cash', icon: 'caja', tone: 'warn', title: 'La caja está cerrada',
    detail: cash.state.data.registers.items.length ? 'Abrila para poder cobrar.' : 'Todavía no hay ninguna caja creada.', href: cash.state.data.registers.items.length ? routeHref('vender') : routeHref('caja'), action: cash.state.data.registers.items.length ? 'Abrir caja' : 'Crear caja' });
  if (stock.state.status === 'ready' && stock.state.data.missingSellable) todos.push({ key: 'sellable', icon: 'productos', tone: 'warn', title: 'Falta indicar desde dónde se vende', detail: 'Elegí qué lugar de la sucursal sale a la venta.', href: routeHref('stock'), action: 'Configurar' });
  if (stock.state.status === 'ready' && stock.state.data.count > 0) todos.push({ key: 'stock', icon: 'productos', tone: 'warn', title: plural(stock.state.data.count, 'talle para reponer', 'talles para reponer'),
    detail: 'Llegaron al mínimo. Ej.: ' + stock.state.data.example + '.', href: stock.state.data.href, action: 'Ver cuáles' });
  if (purchases.state.status === 'ready' && purchases.state.data.summary.orderCount > 0) todos.push({ key: 'purchases', icon: 'compras', tone: 'info',
    title: plural(purchases.state.data.summary.orderCount, 'pedido por recibir', 'pedidos por recibir'), detail: 'Cuando llegue la mercadería, sumala al stock desde Compras.', href: '#/compras/ordenes?vista=pendientes', action: 'Recibir' });
  if (fiados.state.status === 'ready') for (const row of fiados.state.data.summary.filter((entry) => entry.pendingCount > 0)) {
    todos.push({ key: 'debt-' + row.currency, icon: 'clientes', tone: 'bad', title: 'Te deben ' + money(row.outstanding, row.currency), detail: plural(row.pendingCount, 'venta fiada sin pagar', 'ventas fiadas sin pagar') + '. Anotá los pagos desde la ficha de cada uno.', href: routeHref('clientes', new URLSearchParams({ deben: '1' })), action: 'Ver quiénes' });
  }
  if (reservations.state.status === 'ready' && reservations.state.data.items.length) todos.push({ key: 'reservations', icon: 'calendar', tone: 'violet',
    title: plural(reservations.state.data.items.length, 'reserva esperando', 'reservas esperando') + (reservations.state.data.hasMore ? ' o más' : ''),
    detail: reservations.state.data.items.slice(0, 3).map((item) => item.customerName).join(', '), href: routeHref('vender', new URLSearchParams({ reservas: '1' })), action: 'Ver reservas' });
  const failed = [['ventas', sales], ['caja', cash], ['stock', stock], ['fiados', fiados], ['compras', purchases], ['reservas', reservations]]
    .filter(([, read]) => (read as typeof sales).state.status === 'error') as [string, { retry: () => void }][];
  const loading = [sales, cash, stock, fiados, purchases, reservations].some((read) => read.state.status === 'loading');
  const session = cash.state.status === 'ready' ? cash.state.data.session : null;
  const currency = cash.state.status === 'ready' ? cash.state.data.registers.currency : 'ARS';

  return <>
    {cash.state.status === 'ready' && <a className={'home-banner' + (cash.state.data.open ? '' : ' off')} href={routeHref('caja')}>
      <span>{cash.state.data.open
        ? <><b>Caja abierta</b>{session && hours ? ' desde las ' + hours.format(new Date(session.openedAt)) : ''}{cash.state.data.registers.items.length > 1 ? ' · ' + cash.state.data.open.name : ''}</>
        : <><b>Caja cerrada</b> · no se puede cobrar hasta abrirla</>}</span><b>Ver caja ›</b></a>}
    <div className="home-kpis">
      {sales.state.status !== 'denied' && <a className="home-kpi" href={routeHref('ventas')}>
        <span>Vendiste hoy</span>
        {sales.state.status === 'ready' ? (() => {
          const { report, today } = sales.state.data;
          const rows = (report.dailyTotals ?? []).filter((entry) => entry.date === today);
          return rows.length ? rows.map((entry) => <span key={entry.currency} className="home-kpi-value"><b>{money(entry.netSales, entry.currency)}</b>
            <small>{plural(entry.saleCount, 'venta', 'ventas')}</small></span>) : <span className="home-kpi-value"><b>{currency} 0</b><small>Todavía no hubo ventas</small></span>;
        })() : <span className="home-kpi-value"><b>…</b><small> </small></span>}
      </a>}
      {cash.state.status !== 'denied' && <a className="home-kpi" href={routeHref('caja')}>
        <span>Efectivo en caja</span>
        <span className="home-kpi-value"><b>{session ? money(session.expectedCash, currency) : cash.state.status === 'ready' ? currency + ' 0' : '…'}</b>
          <small>{session ? 'Empezó con ' + money(session.openingCash, currency) : cash.state.status === 'ready' ? 'Caja cerrada' : ' '}</small></span>
      </a>}
      {fiados.state.status !== 'denied' && <a className="home-kpi" href={routeHref('clientes', new URLSearchParams({ deben: '1' }))}>
        <span>Te deben</span>
        {fiados.state.status === 'ready' ? (() => {
          const rows = fiados.state.data.summary.filter((row) => row.pendingCount > 0);
          return rows.length ? rows.map((row) => <span key={row.currency} className="home-kpi-value"><b>{money(row.outstanding, row.currency)}</b>
            <small>{plural(row.pendingCount, 'venta fiada', 'ventas fiadas')}</small></span>) : <span className="home-kpi-value"><b>{currency} 0</b><small>Nadie te debe</small></span>;
        })() : <span className="home-kpi-value"><b>…</b><small> </small></span>}
      </a>}
    </div>
    <section className="home-todo" aria-labelledby="home-todo-title">
      <h2 id="home-todo-title">Para resolver</h2>
      {todos.length > 0 && <ul>{todos.map((todo) => <li key={todo.key}>
        <span className="home-todo-mark" data-tone={todo.tone} aria-hidden="true">{todo.icon === 'calendar'
          ? <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16v14H4zM4 10h16M8 3v4M16 3v4" /></svg>
          : <MenuIcon route={todo.icon} />}</span>
        <span className="home-todo-text"><b>{todo.title}</b><small>{todo.detail}</small></span>
        <a className="home-todo-action" href={todo.href}>{todo.action}</a>
      </li>)}</ul>}
      {failed.map(([label, read]) => <p key={label} className="home-todo-error">No pudimos revisar {label}. <button type="button" onClick={read.retry}>Probar de nuevo</button></p>)}
      {!todos.length && loading && <p role="status" className="home-todo-empty">Revisando pendientes…</p>}
      {!todos.length && !loading && !failed.length && <p className="home-todo-empty ok">No hay nada pendiente.{sales.state.status !== 'denied' ? ' ¡Buenas ventas!' : ''}</p>}
    </section>
  </>;
}

export function Home({ branch, loading, cart }: { branch: Store | undefined; loading: boolean; onCreate: () => void; cart?: { units: number; total: string } }) {
  return <section className="home-view" aria-label="Resumen del día">
    {loading && <p role="status">Cargando sucursales…</p>}
    {!loading && !branch && <p>No tenés sucursales asignadas.</p>}
    {branch && <Dashboard key={branch.id} branch={branch} cart={cart} />}
  </section>;
}
