import { routeHref } from '../../app/routes';
import type { Store } from '../../shared/api/client';
import { BranchSetup } from '../home/BranchSetup';
import { useEffect, useState } from 'react';
import { StoreAdmin } from '../stores/StoreAdmin';
import { UserAdmin } from '../users/UserAdmin';
import { PricingAdmin } from '../pricing/PricingAdmin';
import { LabelSettings } from './LabelSettings';
import { AIKeySettings } from './AIKeySettings';
import { SellerSettings } from './SellerSettings';
import { PaymentAdjustmentSettings } from './PaymentAdjustmentSettings';
import { WholesaleSettings } from './WholesaleSettings';
import './configuration.css';

export const configurationViews = [
  ['configuracion/sucursales', 'Sucursales', 'Administrá los datos y el estado de tus locales.'],
  ['configuracion/usuarios', 'Usuarios', 'Gestioná el equipo y sus accesos por sucursal.'],
  ['configuracion/precios', 'Precios', 'Creá listas, editá precios y asigná listas a sucursales.'],
] as const;

type Part = 'vendedores' | 'pagos' | 'etiquetas' | 'facturas';
type Card = { label: string; description: string; icon: string; tone: 'green' | 'blue' | 'amber' | 'violet' } & (
  { kind: 'view'; id: typeof configurationViews[number][0] } | { kind: 'part'; id: Part } | { kind: 'link'; id: string; href: string });

/** The index: one card per screen, each with its own «Guardar». */
const groups: [string, Card[]][] = [
  ['Tu negocio', [
    { kind: 'view', id: 'configuracion/sucursales', label: 'Datos y sucursales', description: 'Nombre, dirección y estado de cada local.', icon: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z', tone: 'green' },
    { kind: 'link', id: 'tienda', href: routeHref('tienda'), label: 'Tienda online', description: 'Lo que ven tus clientes en internet.', icon: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18', tone: 'green' },
    { kind: 'view', id: 'configuracion/precios', label: 'Listas de precios', description: 'Precios por sucursal o mayorista.', icon: 'M3 12V4h8l10 10-8 8zM7.5 7.5h.01', tone: 'green' },
  ]],
  ['Personas', [
    { kind: 'part', id: 'vendedores', label: 'Vendedores y comisiones', description: 'Quién vende y cuánto cobra de comisión.', icon: 'M16 20v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M21 20v-1a4 4 0 0 0-3-3.9M16 4.1a3.5 3.5 0 0 1 0 6.8', tone: 'blue' },
    { kind: 'view', id: 'configuracion/usuarios', label: 'Quién entra al sistema', description: 'Usuarios, contraseñas y qué puede hacer cada uno.', icon: 'M15 7a4 4 0 1 1-3.5 6L4 20.5V17h3v-3h3l1.5-1.5A4 4 0 0 1 15 7zM16 9h.01', tone: 'blue' },
  ]],
  ['Cobrar e imprimir', [
    { kind: 'part', id: 'pagos', label: 'Medios de pago y mayoristas', description: 'Descuento en efectivo, recargo con tarjeta, venta mayorista.', icon: 'M2 6h20v12H2zM2 10h20M6 15h4', tone: 'amber' },
    { kind: 'part', id: 'etiquetas', label: 'Etiquetas', description: 'Tamaño y si llevan precio.', icon: 'M4 9h16M4 15h16M10 3L8 21M16 3l-2 18', tone: 'amber' },
    { kind: 'part', id: 'facturas', label: 'Cargar facturas con una foto', description: 'La lectura automática de facturas de compra.', icon: 'M4 3h12l4 4v14H4zM8 12h8M8 16h5M15 3v5h5', tone: 'violet' },
  ]],
];

type ConfigurationView = 'configuracion' | typeof configurationViews[number][0];
export type ConfigurationAccess = 'loading' | 'allowed' | 'denied' | 'error';

export function Configuration({ view, branch, storeRevision, onStoresChanged, onPricesChanged }: {
  view?: ConfigurationView; branch?: Store; storeRevision: number; onStoresChanged: () => void; onPricesChanged: () => void;
}) {
  const [storesAccess, setStoresAccess] = useState<ConfigurationAccess>('loading');
  const [usersAccess, setUsersAccess] = useState<ConfigurationAccess>('loading');
  const [pricingAccess, setPricingAccess] = useState<ConfigurationAccess>('loading');
  const access = {
    'configuracion/sucursales': storesAccess,
    'configuracion/usuarios': usersAccess,
    'configuracion/precios': pricingAccess,
  };
  const loading = Object.values(access).includes('loading');
  const [part, setPart] = useState<Part | null>(null);
  function open(next: Part | null) {
    setPart(next);
    requestAnimationFrame(() => window.scrollTo({ top: 0 }));
  }
  // Leaving Configuración and coming back shows the index again.
  useEffect(() => { if (view !== 'configuracion') setPart(null); }, [view]);

  return <div hidden={!view}>
    {view === 'configuracion' && !part && <div className="cfg-index">
      {branch && (storesAccess === 'allowed' || usersAccess === 'allowed') && <BranchSetup key={branch.id} branch={branch} storesAllowed={storesAccess === 'allowed'} />}
      {loading && <p role="status">Revisando qué podés configurar…</p>}
      {groups.map(([title, cards]) => {
        const shown = cards.filter((card) => card.kind === 'part' || card.kind === 'link' || access[card.id] === 'allowed' || access[card.id] === 'error');
        return shown.length > 0 && <section key={title} aria-label={title}>
          <h2>{title}</h2>
          <div className="cfg-cards">{shown.map((card) => {
            const body = <><span className="cfg-icon" data-tone={card.tone} aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={card.icon} /></svg></span>
              <span className="cfg-text"><b>{card.label}</b><small>{card.kind === 'view' && access[card.id] === 'error' ? 'Hay un problema de conexión. Abrila para reintentar.' : card.description}</small></span>
              <span className="cfg-go" aria-hidden="true">›</span></>;
            return card.kind === 'part'
              ? <button key={card.id} type="button" className="cfg-card" onClick={() => open(card.id)}>{body}</button>
              : <a key={card.id} className="cfg-card" href={card.kind === 'link' ? card.href : routeHref(card.id)}>{body}</a>;
          })}</div>
        </section>;
      })}
      <p className="cfg-foot">Los vendedores no ven esta sección.</p>
    </div>}
    {view === 'configuracion' && part && <div className="cfg-part">
      <button type="button" className="cfg-back" onClick={() => open(null)}>‹ Configuración</button>
      {part === 'vendedores' && <SellerSettings />}
      {part === 'pagos' && <><PaymentAdjustmentSettings /><WholesaleSettings /></>}
      {part === 'etiquetas' && <LabelSettings />}
      {part === 'facturas' && <AIKeySettings />}
    </div>}
    {view && view !== 'configuracion' && access[view] === 'denied' &&
      <p role="status">No tenés permiso para administrar {configurationViews.find(([id]) => id === view)?.[1].toLocaleLowerCase('es-AR')}.</p>}
    <div className="feature-panel" hidden={view !== 'configuracion/sucursales' || storesAccess === 'denied'}>
      <StoreAdmin onSaved={onStoresChanged} onAccessChange={setStoresAccess} />
    </div>
    <div className="feature-panel" hidden={view !== 'configuracion/usuarios' || usersAccess === 'denied'}>
      <UserAdmin storeRevision={storeRevision} onAccessChange={setUsersAccess} />
    </div>
    <div className="feature-panel" hidden={view !== 'configuracion/precios' || pricingAccess === 'denied'}>
      <PricingAdmin storeRevision={storeRevision} onSaved={onPricesChanged} onAccessChange={setPricingAccess} />
    </div>
  </div>;
}
