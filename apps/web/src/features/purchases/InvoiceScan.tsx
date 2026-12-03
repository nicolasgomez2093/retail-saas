import { useState } from 'react';
import { api, ApiError, type InvoiceScan, type Supplier } from '../../shared/api/client';
import { PhotoPickers, preparePhoto } from '../catalog/ProductPhotos';
import { formatAmount } from '../catalog/quickProduct';
import { itemLabel } from './purchaseFormat';
import { Modal, VariantFinder, type Picked } from './PurchaseParts';
import './invoice-scan.css';

export type ScannedOrder = { supplier: Supplier | null; reference: string; lines: { picked: Picked; quantity: string; cost: string }[] };

type Row = {
  key: number; include: boolean; description: string; code: string; detail: string;
  picked: Picked | null; by: 'barcode' | 'sku' | 'manual' | null; quantity: string; cost: string; choosing: boolean;
};

const readError = (cause: unknown) => cause instanceof ApiError
  ? cause.code === 'invoice_reading_off' ? 'La lectura automática de facturas no está activada en este comercio.' : cause.message
  : cause instanceof Error ? cause.message : 'No pudimos leer la factura.';

/** Photo of a supplier invoice → the lines of a purchase order, reviewed and edited before they reach the order. */
export function InvoiceScanDialog({ storeId, returnTo, onClose, onApply }: {
  storeId: string; returnTo: HTMLElement | null; onClose: () => void; onApply: (order: ScannedOrder) => void;
}) {
  const [phase, setPhase] = useState<'photo' | 'reading' | 'review'>('photo');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  const [scan, setScan] = useState<InvoiceScan | null>(null);
  const [supplier, setSupplier] = useState<Supplier | null>(null);
  const [reference, setReference] = useState('');
  const [rows, setRows] = useState<Row[]>([]);

  async function read(files: File[]) {
    const file = files[0];
    if (!file) return;
    setError('');
    setPreview(URL.createObjectURL(file));
    setPhase('reading');
    try {
      const image = await preparePhoto(file, 2400);
      const result = await api.scanInvoice(storeId, image);
      // Matched lines need the full product and variant to enter the order.
      const details = await Promise.all([...new Set(result.lines.flatMap((line) => line.match ? [line.match.productId] : []))]
        .map((id) => api.product(id).catch(() => null)));
      const pickedOf = (variantId: string): Picked | null => {
        for (const detail of details) {
          const variant = detail?.variants.find((item) => item.id === variantId);
          if (detail && variant) return { product: detail.product, variant };
        }
        return null;
      };
      setRows(result.lines.map((line, index) => {
        const picked = line.match ? pickedOf(line.match.variantId) : null;
        return { key: index, include: true, description: line.description, code: line.code,
          detail: [line.size, line.color].filter(Boolean).join(' · '), picked, by: picked ? line.match!.by : null,
          quantity: line.quantity > 0 ? String(line.quantity) : '', cost: line.unitCost ? formatAmount(line.unitCost) : '', choosing: false };
      }));
      if (result.supplierId) {
        const page = await api.suppliers(result.supplier, 0).catch(() => null);
        setSupplier(page?.items.find((item) => item.id === result.supplierId) ?? null);
      }
      setReference(result.invoiceNumber.slice(0, 60));
      setScan(result);
      setPhase('review');
    } catch (cause) {
      setError(readError(cause));
      setPhase('photo');
    }
  }

  const update = (key: number, change: Partial<Row>) => setRows((current) => current.map((row) => row.key === key ? { ...row, ...change } : row));
  const ready = rows.filter((row) => row.include && row.picked);
  const missing = rows.filter((row) => row.include && !row.picked).length;

  function apply() {
    // The same variant twice adds up into one line.
    const merged = new Map<string, { picked: Picked; quantity: string; cost: string }>();
    for (const row of ready) {
      const previous = merged.get(row.picked!.variant.id);
      const quantity = Number(row.quantity) || 0;
      if (previous) previous.quantity = String((Number(previous.quantity) || 0) + quantity);
      else merged.set(row.picked!.variant.id, { picked: row.picked!, quantity: quantity ? String(quantity) : '', cost: row.cost });
    }
    onApply({ supplier, reference, lines: [...merged.values()] });
  }

  return <Modal wide title="Cargar pedido desde una factura" returnTo={returnTo} onClose={onClose} busy={phase === 'reading'}
    footer={phase === 'review' ? <>
      <button type="button" className="pu-btn" onClick={onClose}>Cancelar</button>
      <button type="button" className="pu-btn primary" disabled={!ready.length} onClick={apply}>
        Pasar {ready.length === 1 ? '1 producto' : ready.length + ' productos'} al pedido</button>
    </> : <button type="button" className="pu-btn" onClick={onClose} disabled={phase === 'reading'}>Cancelar</button>}>
    {phase === 'photo' && <div className="invoice-photo">
      <p>Sacale una foto a la factura o remito del proveedor (que se lea completa y derecha), o elegí la imagen. Leemos proveedor, número y renglones, y antes de guardar revisás todo.</p>
      <PhotoPickers disabled={false} room={1} onFiles={(files) => void read(files)} />
      {error && <p className="pu-alert" role="alert">{error}</p>}
    </div>}
    {phase === 'reading' && <div className="invoice-reading" role="status">
      {preview && <img src={preview} alt="Factura elegida" />}
      <p><span className="invoice-spinner" aria-hidden="true" /> Leyendo la factura… puede tardar unos segundos.</p>
    </div>}
    {phase === 'review' && scan && <div className="invoice-review">
      <div className="invoice-head">
        <div><span className="pu-hint">Proveedor leído</span><b>{scan.supplier || 'No se lee'}</b>{scan.supplierTaxId && <small>CUIT {scan.supplierTaxId}</small>}
          <small className={supplier ? 'ok' : 'warn'}>{supplier ? '✓ Coincide con «' + supplier.name + '»' : 'No está en tus proveedores: elegilo en el pedido.'}</small></div>
        <label>Comprobante<input value={reference} maxLength={60} onChange={(event) => setReference(event.target.value)} /></label>
        {scan.date && <div><span className="pu-hint">Fecha</span><b>{scan.date.split('-').reverse().join('/')}</b></div>}
      </div>
      {missing > 0 && <p className="pu-note warn invoice-missing">{missing === 1 ? 'Un renglón no coincide' : missing + ' renglones no coinciden'} con ningún producto. Elegí el producto o destildalo; los que queden sin producto no pasan al pedido.</p>}
      <div className="pu-table-wrap"><table className="pu-table invoice-table">
        <thead><tr><th scope="col"><span className="pos-sr-only">Incluir</span></th><th scope="col">En la factura</th><th scope="col">Producto</th>
          <th scope="col" className="num">Cantidad</th><th scope="col">Costo unitario</th></tr></thead>
        <tbody>{rows.map((row) => <tr key={row.key} className={!row.include ? 'off' : !row.picked ? 'invalid' : ''}>
          <td><input type="checkbox" checked={row.include} aria-label={'Incluir ' + (row.description || row.code)} onChange={(event) => update(row.key, { include: event.target.checked })} /></td>
          <th scope="row">{row.description || '—'}<small>{[row.code, row.detail].filter(Boolean).join(' · ')}</small></th>
          <td data-label="Producto">{row.picked && !row.choosing ? <div className="invoice-match">
            <b>{row.picked.product.name}</b><small>{itemLabel(row.picked.variant)} · {row.picked.variant.sku}
              {row.by === 'barcode' ? ' · por código de barras' : row.by === 'sku' ? ' · por SKU' : ''}</small>
            <button type="button" className="pu-link" onClick={() => update(row.key, { choosing: true })}>Cambiar</button></div>
            : row.include && <div className="invoice-choose">
              <VariantFinder disabled={false} chosen={new Set()} label={'Producto para ' + (row.description || row.code)}
                onPick={(picked) => update(row.key, { picked, by: 'manual', choosing: false })} />
              {row.choosing && <button type="button" className="pu-link" onClick={() => update(row.key, { choosing: false })}>Dejar el anterior</button>}
            </div>}</td>
          <td data-label="Cantidad" className="num"><input className="qty" inputMode="numeric" value={row.quantity} disabled={!row.include}
            aria-label={'Cantidad de ' + (row.description || row.code)} onChange={(event) => update(row.key, { quantity: event.target.value.replace(/\D/g, '') })} /></td>
          <td data-label="Costo unitario"><input className="cost" inputMode="decimal" value={row.cost} disabled={!row.include} placeholder="Opcional"
            aria-label={'Costo de ' + (row.description || row.code)} onChange={(event) => update(row.key, { cost: event.target.value })} /></td>
        </tr>)}</tbody>
      </table></div>
      <p className="pu-hint">La lectura puede equivocarse: revisá cantidades y costos contra la factura. Nada se guarda hasta que registres el pedido.</p>
    </div>}
  </Modal>;
}
