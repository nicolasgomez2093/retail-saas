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
    { kind: 'view', id: 'configuracion/sucursales', label: 'Datos y sucursales', description: 'Nombre, dirección y estado de cada local.', icon: '⌂', tone: 'green' },
    { kind: 'link', id: 'tienda', href: routeHref('tienda'), label: 'Tienda online', description: 'Lo que ven tus clientes en internet.', icon: '◍', tone: 'green' },
    { kind: 'view', id: 'configuracion/precios', label: 'Listas de precios', description: 'Precios por sucursal o mayorista.', icon: '$', tone: 'green' },
  ]],
  ['Personas', [
    { kind: 'part', id: 'vendedores', label: 'Vendedores y comisiones', description: 'Quién vende y cuánto cobra de comisión.', icon: '☺', tone: 'blue' },
    { kind: 'view', id: 'configuracion/usuarios', label: 'Quién entra al sistema', description: 'Usuarios, contraseñas y qué puede hacer cada uno.', icon: '⚿', tone: 'blue' },
  ]],
  ['Cobrar e imprimir', [
    { kind: 'part', id: 'pagos', label: 'Medios de pago y recargos', description: 'Descuento en efectivo, recargo con tarjeta.', icon: '▭', tone: 'amber' },
    { kind: 'part', id: 'etiquetas', label: 'Etiquetas', description: 'Tamaño y si llevan precio.', icon: '⌗', tone: 'amber' },
    { kind: 'part', id: 'facturas', label: 'Cargar facturas con una foto', description: 'La lectura automática de facturas de compra.', icon: '◫', tone: 'violet' },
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
            const body = <><span className="cfg-icon" data-tone={card.tone} aria-hidden="true">{card.icon}</span>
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
      {part === 'pagos' && <PaymentAdjustmentSettings />}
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
