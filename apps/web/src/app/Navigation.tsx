import { resolveRoute, routeHref, type Destination } from './routes';
import { useEffect, useSyncExternalStore } from 'react';
import { stockViews } from '../features/inventory/Inventory';
import { api } from '../shared/api/client';
import {
  checkNavigationAccess, navigationAccess, navigationAccessKey, navigationAccessVersion, recordNavigationAccess, subscribeNavigationAccess,
} from '../shared/api/navigationAccess';

// catalog and reports are owner tools: a seller does not see them in the menu.
type AccessResource = 'cash' | 'stock' | 'purchases' | 'suppliers' | 'stores' | 'users' | 'prices' | 'storefront' | 'catalog' | 'reports';
type Entry = { label: string; route: Destination; access?: AccessResource };
type Group = { id: string; label: string; entries: Entry[] };
const stockEntries: Entry[] = stockViews.map(([route, label]) => ({ label, route, access: 'stock' }));
const groups: Group[] = [
  { id: 'inicio', label: 'Inicio', entries: [{ label: 'Inicio', route: 'inicio' }] },
  { id: 'vender', label: 'Vender', entries: [{ label: 'Vender', route: 'vender', access: 'cash' }] },
  { id: 'ventas', label: 'Ventas', entries: [{ label: 'Ventas', route: 'ventas', access: 'cash' }] },
  // Stock lives with the products: one place for the merchandise.
  { id: 'productos', label: 'Productos', entries: [
    { label: 'Productos', route: 'productos', access: 'catalog' }, ...stockEntries,
    { label: 'Listas de precios', route: 'configuracion/precios', access: 'prices' },
  ] },
  { id: 'clientes', label: 'Clientes', entries: [{ label: 'Clientes', route: 'clientes', access: 'cash' }, { label: 'Quién te debe', route: 'fiados', access: 'cash' }] },
  { id: 'compras', label: 'Compras', entries: [
    { label: 'Compras', route: 'compras', access: 'purchases' },
    { label: 'Proveedores', route: 'proveedores', access: 'suppliers' },
  ] },
  { id: 'caja', label: 'Caja', entries: [{ label: 'Caja', route: 'caja', access: 'cash' }] },
  { id: 'reportes', label: 'Reportes', entries: [{ label: 'Reportes', route: 'reportes', access: 'reports' }] },
  { id: 'tienda', label: 'Tienda online', entries: [{ label: 'Tienda online', route: 'tienda', access: 'storefront' }] },
  // The hub behind «Más» on phones, plus the administration pages under Configuración.
  { id: 'gestion', label: 'Configuración', entries: [
    { label: 'Más opciones', route: 'gestion' },
    { label: 'Configuración', route: 'configuracion' },
    { label: 'Sucursales', route: 'configuracion/sucursales', access: 'stores' },
    { label: 'Usuarios y permisos', route: 'configuracion/usuarios', access: 'users' },
  ] },
];
const mobileEntries: Entry[] = [
  { label: 'Inicio', route: 'inicio' }, { label: 'Vender', route: 'vender', access: 'cash' },
  { label: 'Ventas', route: 'ventas', access: 'cash' }, { label: 'Productos', route: 'productos', access: 'catalog' },
  { label: 'Clientes', route: 'clientes', access: 'cash' }, { label: 'Caja', route: 'caja', access: 'cash' },
];

export function navigationContext(destination: Destination) {
  const menuRoute = destination === 'compras/pendientes' ? 'compras' : destination;
  const group = groups.find((candidate) => candidate.entries.some((entry) => entry.route === menuRoute)) ?? groups[0];
  const entry = group.entries.find((candidate) => candidate.route === menuRoute) ?? groups[0].entries[0];
  return { route: destination, menuRoute, group: group.id, groupLabel: group.label, entry,
    label: destination === 'compras/pendientes' ? 'Pendientes de recepción' : entry.label };
}

export function useRouteAccess(context: ReturnType<typeof navigationContext>, branchId?: string) {
  useSyncExternalStore(subscribeNavigationAccess, navigationAccessVersion);
  return entryAccess(context.entry, branchId);
}

function accessKey(resource: AccessResource, branchId?: string) {
  switch (resource) {
    case 'cash': return navigationAccessKey('/cash-registers', branchId);
    case 'purchases': return navigationAccessKey('/purchase-orders', branchId);
    case 'suppliers': return '/suppliers';
    case 'stores': return '/stores/admin';
    case 'users': return '/users';
    case 'prices': return '/price-lists';
    case 'storefront': return '/storefront';
    case 'catalog': return navigationAccessKey('/catalog#manage', branchId);
    case 'reports': return navigationAccessKey('/reports#manage', branchId);
    case 'stock': return '';
  }
}

function entryAccess(entry: Entry, branchId?: string) {
  const resource = entry.access;
  if (!resource) {
    if (entry.route === 'configuracion') {
      const outcomes = [navigationAccess('/stores/admin'), navigationAccess('/users')];
      if (outcomes.includes('allowed')) return 'allowed';
      if (outcomes.every((value) => value === 'denied')) return 'denied';
      return 'checking';
    }
    return 'allowed';
  }
  // Stock, movements and adjustments: hidden only from who just adds photos (Mostrador), who sees the product list alone.
  if (resource === 'stock') return !branchId ? 'denied' : navigationAccess(stockTabsKey(branchId)) === 'denied' ? 'denied' : 'allowed';
  if ((resource === 'cash' || resource === 'purchases' || resource === 'reports') && !branchId) return 'denied';
  return navigationAccess(accessKey(resource, branchId)) ?? 'checking';
}

const stockTabsKey = (branchId?: string) => navigationAccessKey('/stock#tabs', branchId);

/** Whether Productos shows the Stock, Movimientos and Ajustes tabs. */
export function useStockTabs(branchId?: string) {
  useSyncExternalStore(subscribeNavigationAccess, navigationAccessVersion);
  return Boolean(branchId) && navigationAccess(stockTabsKey(branchId)) !== 'denied';
}

function probe(resource: AccessResource, branchId?: string, retry = false) {
  if (resource === 'stock') return;
  const key = accessKey(resource, branchId);
  switch (resource) {
    case 'cash': if (branchId) checkNavigationAccess(key, () => api.cashRegisters(branchId), retry); break;
    case 'purchases': if (branchId) checkNavigationAccess(key, () => api.purchaseOrders(branchId, 0, {
      status: '', query: '', fromDate: '', toDate: '',
    }), retry); break;
    case 'suppliers': checkNavigationAccess(key, () => api.suppliers('', 0), retry); break;
    case 'stores': checkNavigationAccess(key, api.managedStores, retry); break;
    case 'users': checkNavigationAccess(key, api.users, retry); break;
    case 'prices': checkNavigationAccess(key, api.priceLists, retry); break;
    case 'storefront': checkNavigationAccess(key, api.storefront, retry); break;
    case 'catalog':
      if (navigationAccess(key) && !retry) break;
      recordNavigationAccess(key, 'checking');
      // Whoever edits the catalog or its photos, or works the stock (adjust, minimums, transfers) keeps Productos in the menu.
      void Promise.all([api.products('', 0), branchId ? api.existences(branchId, '').catch(() => null) : null]).then(([page, stock]) => {
        const works = stock && (stock.access.canAdjust || stock.access.canManageMinimums || stock.access.canTransfer || stock.access.canManageLocations);
        recordNavigationAccess(key, page.canManage || page.canPhotos || works ? 'allowed' : 'denied');
        recordNavigationAccess(stockTabsKey(branchId), page.canPhotos && !page.canManage && !works ? 'denied' : 'allowed');
      }).catch(() => recordNavigationAccess(key, 'error'));
      break;
    case 'reports':
      if (!branchId || navigationAccess(key) && !retry) break;
      recordNavigationAccess(key, 'checking');
      void api.cashRegisters(branchId).then(registers => recordNavigationAccess(key, registers.canManage ? 'allowed' : 'denied'))
        .catch(() => recordNavigationAccess(key, 'error'));
      break;
  }
}
const iconPaths: Partial<Record<Destination, string>> = {
  inicio: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  vender: 'M6 8h12l-1 12H7L6 8zM9 8a3 3 0 0 1 6 0',
  ventas: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6',
  productos: 'M3 12V4h8l10 10-8 8zM7.5 7.5h.01',
  stock: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10',
  clientes: 'M16 20v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M21 20v-1a4 4 0 0 0-3-3.9M16 4.1a3.5 3.5 0 0 1 0 6.8',
  compras: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10',
  caja: 'M3 7h18v12H3zM3 7l2-3h14l2 3M16 13h2',
  reportes: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  tienda: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18',
  configuracion: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M14 4v4M8 10v4M16 16v4',
  gestion: 'M5 12h.01M12 12h.01M19 12h.01',
};
export function MenuIcon({ route }: { route: Destination }) {
  const path = iconPaths[route];
  if (!path) return null;
  return <svg className="menu-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={route === 'gestion' ? 3 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>;
}
const desktopEntries: Entry[] = [
  { label: 'Inicio', route: 'inicio' }, { label: 'Vender', route: 'vender', access: 'cash' },
  { label: 'Ventas', route: 'ventas', access: 'cash' }, { label: 'Productos', route: 'productos', access: 'catalog' },
  { label: 'Clientes', route: 'clientes', access: 'cash' }, { label: 'Compras', route: 'compras', access: 'purchases' },
  { label: 'Caja', route: 'caja', access: 'cash' }, { label: 'Reportes', route: 'reportes', access: 'reports' },
];

export function SalesShortcut({ branchId, primary = false, label = 'Ir a vender', icon }: { branchId?: string; primary?: boolean; label?: string; icon?: string }) {
  useSyncExternalStore(subscribeNavigationAccess, navigationAccessVersion);
  if (entryAccess(mobileEntries[1], branchId) !== 'allowed') return null;
  return <a className={primary ? 'primary-link' : 'primary-link workspace-shortcut'} href="#/vender">{icon && <span aria-hidden="true">{icon}</span>}{label}</a>;
}

export function Navigation({ destination, branchId, user, busy, onLogout, onCurrentLink }: {
  destination: ReturnType<typeof navigationContext>; branchId?: string; user: string; busy: boolean;
  onLogout: () => void; onCurrentLink: () => void;
}) {
  useSyncExternalStore(subscribeNavigationAccess, navigationAccessVersion);
  function menuHref(route: Destination) {
    const hash = window.location.hash;
    const current = resolveRoute(hash);
    if ((route === 'productos' || route === 'stock' || route === 'stock/movimientos') && current.destination === route) return hash;
    if (current.destination === route || (route === 'compras' && current.destination === 'compras/pendientes')) return current.href;
    return routeHref(route);
  }


  useEffect(() => {
    const handle = window.setTimeout(() => {
      probe('cash', branchId);
      probe('purchases', branchId);
      probe('stores', branchId);
      probe('users', branchId);
      probe('storefront', branchId);
      probe('prices', branchId);
      probe('catalog', branchId);
      probe('reports', branchId);
      if (destination.entry.access) probe(destination.entry.access, branchId);
      if (destination.route === 'configuracion' || destination.route === 'gestion') {
        probe('stores', branchId);
        probe('users', branchId);
      }
      for (const group of groups) {
        if (group.id === destination.group) {
          for (const { access } of group.entries) {
            if (access) probe(access, branchId);
          }
        }
      }
    }, 0);
    return () => window.clearTimeout(handle);
  }, [branchId, destination.group, destination.route, destination.entry.access]);

  const shownMobile = mobileEntries.filter(entry => entryAccess(entry, branchId) !== 'denied').slice(0, 4);
  function renderEntry(entry: Entry, mobile = false) {
    const access = entryAccess(entry, branchId);
    const route = entry.route;
    const direct = destination.menuRoute === route;
    const group = navigationContext(route).group;
    const contextual = route !== 'gestion' && group !== 'gestion' && destination.group === group;
    // Desktop: administration pages light up Configuración. Phones: «Más» covers every section without its own tab.
    const management = mobile
      ? route === 'gestion' && !shownMobile.some(candidate => navigationContext(candidate.route).group === destination.group)
      : route === 'configuracion' && destination.group === 'gestion' && destination.menuRoute !== 'gestion';
    return <a key={route} href={menuHref(route)} className={mobile ? undefined : 'navigation-group'}
      aria-current={direct || contextual || management ? 'page' : undefined}
      aria-disabled={access !== 'allowed' || undefined}
      onClick={event => {
        if (access !== 'allowed') { event.preventDefault(); return; }
        if (window.location.hash === event.currentTarget.hash) onCurrentLink();
      }}>
      <span className="reference-nav-icon" aria-hidden="true"><MenuIcon route={route} /></span>{entry.label}
    </a>;
  }

  // «Más» only when it leads somewhere; while access is still being checked it stays, to avoid flicker.
  function hasMore(mobile: boolean) {
    const { cards, admin } = hubContent(branchId, mobile);
    return cards.length > 0 || admin.length > 0;
  }

  const initials = user.trim().split(/\s+/).slice(0, 2).map(part => [...part][0]).join('').toUpperCase() || 'U';
  return <>
    <aside className="sidebar retail-sidebar reference-sidebar">
      <div className="brand" aria-label="Retail">retail<span className="commercial-brand-dot">•</span></div>
      <nav id="retail-navigation" className="retail-navigation" aria-label="Navegación principal">
        {desktopEntries.filter(entry => entryAccess(entry, branchId) !== 'denied').map(entry => renderEntry(entry))}
      </nav>
      <footer className="reference-sidebar-footer">
        {entryAccess({ label: 'Tienda online', route: 'tienda', access: 'storefront' }, branchId) !== 'denied' && renderEntry({ label: 'Tienda online', route: 'tienda', access: 'storefront' })}
        {entryAccess({ label: 'Configuración', route: 'configuracion' }, branchId) !== 'denied' ? renderEntry({ label: 'Configuración', route: 'configuracion' })
          : hasMore(false) && renderEntry({ label: 'Más opciones', route: 'gestion' })}
        <details className="navigation-account">
          <summary aria-label={'Cuenta de ' + user}><span aria-hidden="true">{initials}</span><strong>{user}<small>Tocá para salir</small></strong></summary>
          <button type="button" disabled={busy} onClick={onLogout}>Cerrar sesión</button>
        </details>
      </footer>
    </aside>
    <nav className="mobile-bottom-nav retail-bottom-nav reference-bottom" aria-label="Accesos rápidos">
      {[...shownMobile, ...(hasMore(true) ? [{ label: 'Más', route: 'gestion' } as Entry] : [])].map(entry => renderEntry(entry, true))}
    </nav>
  </>;
}

const hubCards: (Entry & { description: string })[] = [
  { route: 'caja', access: 'cash', label: 'Caja y movimientos', description: 'Apertura, cierre y arqueo' },
  { route: 'compras', access: 'purchases', label: 'Compras y proveedores', description: 'Pedidos y recepción' },
  { route: 'reportes', access: 'reports', label: 'Reportes', description: 'Ventas e indicadores' },
  { route: 'productos', access: 'catalog', label: 'Productos', description: 'Artículos, talles, precios y stock' },
  { route: 'clientes', access: 'cash', label: 'Clientes', description: 'Contactos y saldos' },
  { route: 'tienda', access: 'storefront', label: 'Tienda online', description: 'Catálogo público y pedidos por WhatsApp' },
];

/** What «Más opciones» would show: sections the user may open that the menu on screen does not already list. */
function hubContent(branchId: string | undefined, mobile: boolean) {
  const skip: Destination[] = (mobile
    ? mobileEntries.filter(entry => entryAccess(entry, branchId) !== 'denied').slice(0, 4)
    : desktopEntries.filter(entry => entryAccess(entry, branchId) !== 'denied')).map(entry => entry.route);
  const cards = hubCards.filter(card => entryAccess(card, branchId) !== 'denied' && !skip.includes(card.route));
  const admin = [{ label: 'Listas de precios', route: 'configuracion/precios', access: 'prices' } as Entry, { label: 'Configuración', route: 'configuracion' } as Entry]
    .filter(entry => entryAccess(entry, branchId) !== 'denied');
  return { cards, admin };
}

export function ManagementHub({ branchId }: { branchId?: string }) {
  useSyncExternalStore(subscribeNavigationAccess, navigationAccessVersion);
  const { cards } = hubContent(branchId, window.matchMedia('(max-width: 760px)').matches);
  return <>
    <p className="reference-management-intro">Herramientas para operar y administrar tu comercio.</p>
    <nav className="commercial-management reference-management" aria-label="Operaciones de gestión">
      {cards.map(card => {
        const access = entryAccess(card, branchId);
        return <a key={card.route} href={routeHref(card.route)} aria-disabled={access !== 'allowed' || undefined}
          onClick={event => {
            if (access !== 'allowed') event.preventDefault();
            if (access === 'error' && card.access) probe(card.access, branchId, true);
          }}>
          <span aria-hidden="true"><MenuIcon route={card.route} /></span>
          <strong>{card.label} →</strong><small>{card.description}</small>
        </a>;
      })}
    </nav>
    <ContextualAdministration branchId={branchId} />
  </>;
}

function ContextualAdministration({ branchId }: { branchId?: string }) {
  const entries: Entry[] = [
    { label: 'Listas de precios', route: 'configuracion/precios', access: 'prices' },
    { label: 'Configuración', route: 'configuracion' },
  ];
  const allowed = entries.filter(entry => entryAccess(entry, branchId) === 'allowed');
  if (!allowed.length) return null;
  return <nav className="report-links" aria-label="Administración del comercio">
    {allowed.map(entry => <a key={entry.route} href={routeHref(entry.route)}>{entry.label}</a>)}
  </nav>;
}
