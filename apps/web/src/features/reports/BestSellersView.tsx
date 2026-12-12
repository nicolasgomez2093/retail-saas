import { useEffect, useState } from 'react';
import { api, type BestSellerProduct, type BestSellers, type Store } from '../../shared/api/client';
import { BarList } from './charts';
import { money, units } from './format';

/** Under this many units left, a size or color that sells is flagged to buy again. */
const lowStock = 3;
const firstOpen = 3;

/** Reportes → Más vendidos: products ranked by units kept, opened by size and color, with what is left in the store. */
export function BestSellersView({ store, filters, query, revision, active }: {
  store: Store; filters: { fromDate: string; toDate: string }; query: string; revision: number; active: boolean;
}) {
  const [retry, setRetry] = useState(0);
  const key = JSON.stringify([store.id, filters, query, revision, retry]);
  const [state, setState] = useState<{ key: string; data?: BestSellers; error?: string }>();
  const [shown, setShown] = useState<BestSellers>();
  const current = state?.key === key ? state : undefined;
  const data = current?.data ?? shown;

  useEffect(() => {
    if (!active || !filters.fromDate) return;
    let live = true;
    api.bestSellers(store.id, filters.fromDate, filters.toDate, query).then((result) => {
      if (!live) return;
      setState({ key, data: result });
      setShown(result);
    }, (cause: unknown) => { if (live) setState({ key, error: cause instanceof Error ? cause.message : 'No pudimos armar el ranking.' }); });
    return () => { live = false; };
  }, [active, store.id, filters, query, key]);

  const loading = active && !current;
  return <div className="rp-body" aria-busy={loading} data-stale={(loading && Boolean(data)) || undefined}>
    {current?.error && <div className="pu-card pu-panelbody sr-block">
      <p className="pu-alert" role="alert">{current.error}</p>
      <button type="button" className="pu-btn" onClick={() => setRetry((value) => value + 1)}>Reintentar</button>
    </div>}
    {loading && !data && <p className="pu-status" role="status">Armando el ranking…</p>}
    {data && <>
      <div className="bs-attributes">
        <div className="pu-card pu-panelbody sr-block">
          <div className="sr-title"><h3>Talles más vendidos</h3></div>
          <BarList label="Talles más vendidos" emptyText="Sin ventas en este período."
            rows={data.sizes.map((row) => ({ key: row.value, label: row.value || 'Sin talle', value: row.netUnits, display: units(row.netUnits) }))} />
        </div>
        <div className="pu-card pu-panelbody sr-block">
          <div className="sr-title"><h3>Colores más vendidos</h3></div>
          <BarList label="Colores más vendidos" emptyText="Sin ventas en este período."
            rows={data.colors.map((row) => ({ key: row.value, label: row.value || 'Sin color', value: row.netUnits, display: units(row.netUnits) }))} />
        </div>
      </div>
      <div className="pu-card">
        <div className="pu-panelhead"><div>
          <h3>Productos más vendidos</h3>
          <p>Unidades que se llevaron los clientes: lo vendido y lo entregado en cambios, menos las devoluciones. Al lado, lo que queda hoy en la sucursal.</p>
        </div></div>
        {data.products.length === 0 ? <div className="pu-empty"><p>No hubo ventas en este período{query ? ' para «' + query + '»' : ''}.</p></div>
          : <ol className="bs-list">{data.products.map((product, index) => <BestSellerRow key={product.currency + product.productId} product={product}
            position={index + 1} initiallyOpen={index < firstOpen} />)}</ol>}
      </div>
    </>}
  </div>;
}

function BestSellerRow({ product, position, initiallyOpen }: { product: BestSellerProduct; position: number; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const toBuy = product.variants.filter((variant) => variant.netUnits > 0 && variant.available <= lowStock).length;
  const panel = 'bs-variants-' + product.productId;
  return <li className="bs-row">
    <button type="button" className="bs-head" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
      <span className="bs-position">{position}</span>
      <span className="bs-name"><b>{product.product}</b>
        <small>{product.variants.length === 1 ? '1 variante' : product.variants.length + ' talles y colores'}{toBuy ? ' · ' : ''}
          {toBuy > 0 && <em>{toBuy === 1 ? '1 para reponer' : toBuy + ' para reponer'}</em>}</small></span>
      <span className="bs-figure"><small>Vendidas</small><b>{units(product.netUnits)}</b></span>
      <span className="bs-figure"><small>Facturado</small><b>{money(product.currency, product.netSales)}</b></span>
      <span className="bs-figure"><small>Quedan</small><b>{units(product.available)}</b></span>
      <span className="bs-toggle" aria-hidden="true">{open ? '▴' : '▾'}</span>
    </button>
    {open && <table id={panel} className="bs-variants">
      <thead><tr><th scope="col">Talle</th><th scope="col">Color</th><th scope="col">SKU</th>
        <th scope="col" className="num">Vendidas</th><th scope="col" className="num">Quedan</th></tr></thead>
      <tbody>{product.variants.map((variant) => {
        const restock = variant.netUnits > 0 && variant.available <= lowStock;
        return <tr key={variant.variantId} className={variant.netUnits <= 0 ? 'idle' : undefined}>
          <td>{variant.size || '—'}</td><td>{variant.color || '—'}</td><td className="bs-sku">{variant.sku}</td>
          <td className="num">{variant.netUnits}{variant.returnedUnits > 0 && <small>{variant.returnedUnits} devuelta{variant.returnedUnits === 1 ? '' : 's'}</small>}</td>
          <td className="num">{restock ? <span className="bs-restock">{Math.max(variant.available, 0)} · reponer</span> : Math.max(variant.available, 0)}</td>
        </tr>;
      })}</tbody>
    </table>}
  </li>;
}
