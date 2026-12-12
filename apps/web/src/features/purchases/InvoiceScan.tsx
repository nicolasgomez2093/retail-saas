import { useEffect, useState, type ChangeEvent } from 'react';
import { routeHref } from '../../app/routes';
import { api, ApiError, type InvoiceScan, type Supplier, type Term } from '../../shared/api/client';
import { PhotoPickers, preparePhoto } from '../catalog/ProductPhotos';
import { formatAmount, parsePrice } from '../catalog/quickProduct';
import { groupId, groupNewProducts, quickVariantsFor } from './invoiceProducts';
import { itemLabel, newKey } from './purchaseFormat';
import { Modal, SupplierPicker, VariantFinder, type Picked } from './PurchaseParts';
import './invoice-scan.css';

export type ScannedOrder = { supplier: Supplier | null; reference: string; lines: { picked: Picked; quantity: string; cost: string }[] };

type Row = {
  key: number; include: boolean; description: string; code: string; detail: string;
  picked: Picked | null; by: 'barcode' | 'sku' | 'name' | 'manual' | 'new' | null; quantity: string; cost: string; choosing: boolean;
  /** Not in the catalog: create it as a new product (name, size, color as read; editable). */
  create: boolean; name: string; size: string; color: string;
};
type GroupExtra = { categoryId: string; price: string; key: string };

const maxFileBytes = 8 * 1024 * 1024;

// The API's 5xx answers reach the screen as a generic text: the reading problems are told apart by their code.
const readMessages: Record<string, string> = {
  invoice_reading_off: 'La lectura automática de facturas no está activada: cargá una clave de IA en Configuración.',
  ai_busy: 'El servicio de IA está saturado en este momento (pasa a veces en el plan gratis). Esperá unos segundos y probá de nuevo.',
  ai_key_rejected: 'El proveedor de IA rechazó la clave del comercio. Revisala o volvé a cargarla en Configuración.',
  ai_quota: 'La cuenta de IA del comercio llegó a su límite de uso o no tiene crédito. Probá más tarde o revisá la cuenta.',
};
const readError = (cause: unknown) => cause instanceof ApiError
  ? (cause.code && readMessages[cause.code]) || cause.message
  : cause instanceof Error ? cause.message : 'No pudimos leer la factura.';

const createError = (cause: unknown, name: string) => cause instanceof ApiError && cause.status === 403
  ? 'No tenés permiso para crear productos. Elegí uno existente para «' + name + '» o pedile a quien administra el catálogo.'
  : 'No pudimos crear «' + name + '»: ' + (cause instanceof Error ? cause.message : 'probá de nuevo.');

/** Photo or PDF of a supplier invoice → the lines of a purchase order, reviewed and edited before they reach the order.
 * Lines that are not in the catalog can be created as new products when confirming. */
export function InvoiceScanDialog({ enabled: known, storeId, returnTo, onClose, onApply }: {
  enabled: boolean; storeId: string; returnTo: HTMLElement | null; onClose: () => void; onApply: (order: ScannedOrder) => void;
}) {
  // The key may have been loaded in Configuración after this screen opened: ask again on every opening.
  const [enabled, setEnabled] = useState(known);
  useEffect(() => {
    let current = true;
    void api.invoiceScanStatus().then((status) => { if (current) setEnabled(status.enabled); }).catch(() => undefined);
    return () => { current = false; };
  }, []);
  const [phase, setPhase] = useState<'photo' | 'reading' | 'review' | 'creating'>('photo');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ image: string } | { file: string } | null>(null);
  const [scan, setScan] = useState<InvoiceScan | null>(null);
  const [supplier, setSupplier] = useState<Supplier | null>(null);
  const [reference, setReference] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [extras, setExtras] = useState<Record<string, GroupExtra>>({});
  const [categories, setCategories] = useState<Term[] | null>(null);

  useEffect(() => {
    if (phase !== 'review' || categories) return;
    let current = true;
    void api.classifications().then((data) => { if (current) setCategories(data.categories); }).catch(() => { if (current) setCategories([]); });
    return () => { current = false; };
  }, [phase, categories]);

  async function read(file: File | undefined) {
    if (!file) return;
    setError('');
    const pdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    if (pdf && file.size > maxFileBytes) {
      setError('El PDF pesa más de 8 MB. Probá con uno más liviano o sacale una foto.');
      return;
    }
    setPreview(pdf ? { file: file.name } : { image: URL.createObjectURL(file) });
    setPhase('reading');
    try {
      const body = pdf ? new Blob([file], { type: 'application/pdf' }) : await preparePhoto(file, 2400);
      const result = await api.scanInvoice(storeId, body);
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
          quantity: line.quantity > 0 ? String(line.quantity) : '', cost: line.unitCost ? formatAmount(line.unitCost) : '', choosing: false,
          create: !picked, name: (line.product || line.description).slice(0, 160), size: line.size, color: line.color };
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
  const toCreate = rows.filter((row) => row.include && !row.picked && row.create);
  const groups = groupNewProducts(toCreate.map((row) => ({ key: row.key, name: row.name, size: row.size, color: row.color, code: row.code })));
  const extraOf = (id: string): GroupExtra => extras[id] ?? { categoryId: '', price: '', key: '' };
  const setExtra = (id: string, change: Partial<GroupExtra>) => setExtras((current) => ({ ...current, [id]: { ...extraOf(id), ...change } }));
  const unnamed = toCreate.filter((row) => !groupId(row.name)).length;
  const missing = rows.filter((row) => row.include && !row.picked && !row.create).length;
  const badPrice = groups.find((group) => parsePrice(extraOf(group.id).price) === undefined);
  const tooMany = groups.find((group) => quickVariantsFor(group, null).variants.length > 50);
  const ready = rows.filter((row) => row.include && (row.picked || (row.create && groupId(row.name))));
  const busy = phase === 'reading' || phase === 'creating';

  function finish(current: Row[]) {
    // The same variant twice adds up into one line.
    const merged = new Map<string, { picked: Picked; quantity: string; cost: string }>();
    for (const row of current.filter((item) => item.include && item.picked)) {
      const previous = merged.get(row.picked!.variant.id);
      const quantity = Number(row.quantity) || 0;
      if (previous) previous.quantity = String((Number(previous.quantity) || 0) + quantity);
      else merged.set(row.picked!.variant.id, { picked: row.picked!, quantity: quantity ? String(quantity) : '', cost: row.cost });
    }
    onApply({ supplier, reference, lines: [...merged.values()] });
  }

  async function apply() {
    if (busy || unnamed || badPrice || tooMany) return;
    setError('');
    setPhase('creating');
    let current = rows;
    for (const group of groups) {
      const extra = extraOf(group.id);
      // The same key on a retry: a product already created is not created twice.
      const key = extra.key || newKey();
      if (!extra.key) setExtra(group.id, { key });
      const { attributes, variants, indexOf } = quickVariantsFor(group, parsePrice(extra.price) ?? null);
      try {
        const result = await api.quickCreateProduct({ product: { name: group.name, description: '', categoryId: extra.categoryId || null },
          storeId, locationId: '', attributes, variants }, key);
        const pickedOf = new Map(group.lines.map((line) => [line.key, { product: result.product, variant: result.variants[indexOf.get(line.key)!].variant }]));
        current = current.map((row) => pickedOf.has(row.key) ? { ...row, picked: pickedOf.get(row.key)!, by: 'new', create: false } : row);
        setRows(current);
      } catch (cause) {
        setError(createError(cause, group.name));
        setPhase('review');
        return;
      }
    }
    finish(current);
  }

  const pickFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    void read(file);
  };

  return <Modal wide title="Cargar pedido desde una factura" returnTo={returnTo} onClose={onClose} busy={busy}
    footer={phase === 'review' || phase === 'creating' ? <>
      <button type="button" className="pu-btn" onClick={onClose} disabled={busy}>Cancelar</button>
      <button type="button" className="pu-btn primary" disabled={!ready.length || busy || Boolean(unnamed || badPrice || tooMany)} onClick={() => void apply()}>
        {phase === 'creating' ? 'Creando productos…' : groups.length
          ? 'Crear ' + (groups.length === 1 ? '1 producto' : groups.length + ' productos') + ' y pasar al pedido'
          : 'Pasar ' + (ready.length === 1 ? '1 renglón' : ready.length + ' renglones') + ' al pedido'}</button>
    </> : <button type="button" className="pu-btn" onClick={onClose} disabled={busy}>Cancelar</button>}>
    {phase === 'photo' && !enabled && <div className="invoice-photo">
      <p className="pu-note warn">La lectura de facturas todavía no está activada en este comercio.</p>
      <p>Quien administra el comercio la activa en <a href={routeHref('configuracion')} onClick={onClose}><b>Configuración → Lectura de facturas con IA</b></a>, pegando una clave de Gemini (tiene plan gratis) o de Claude. Después volvé acá y subí la foto o el PDF de la factura.</p>
    </div>}
    {phase === 'photo' && enabled && <div className="invoice-photo">
      <p>Sacale una foto a la factura o remito del proveedor (que se lea completa y derecha), o subí el PDF. Leemos proveedor, número y renglones, y antes de guardar revisás todo.</p>
      <div className="invoice-pickers">
        <PhotoPickers disabled={false} room={1} onFiles={(files) => void read(files[0])} />
        <label className="photo-picker"><span aria-hidden="true">📄</span> Subir PDF
          <input type="file" accept="application/pdf,.pdf" onChange={pickFile} /></label>
      </div>
      {error && <p className="pu-alert" role="alert">{error}</p>}
    </div>}
    {phase === 'reading' && <div className="invoice-reading" role="status">
      {preview && 'image' in preview && <img src={preview.image} alt="Factura elegida" />}
      {preview && 'file' in preview && <p className="invoice-file"><span aria-hidden="true">📄</span> {preview.file}</p>}
      <p><span className="invoice-spinner" aria-hidden="true" /> Leyendo la factura… puede tardar unos segundos.</p>
    </div>}
    {(phase === 'review' || phase === 'creating') && scan && <div className="invoice-review">
      <div className="invoice-head">
        <div className="invoice-supplier"><span className="pu-hint">Proveedor leído</span><b>{scan.supplier || 'No se lee'}</b>{scan.supplierTaxId && <small>CUIT {scan.supplierTaxId}</small>}
          {supplier ? <small className="ok">✓ Proveedor del pedido: «{supplier.name}» <button type="button" className="pu-link" disabled={busy} onClick={() => setSupplier(null)}>Cambiar</button></small>
            : <><small className="warn">No está en tus proveedores: buscalo o crealo acá, sin perder la factura.</small>
              <SupplierPicker value={null} disabled={busy} initialQuery={scan.supplier ?? ''} initialTaxId={scan.supplierTaxId ?? ''} onChange={setSupplier} /></>}</div>
        <label>Comprobante<input value={reference} maxLength={60} disabled={busy} onChange={(event) => setReference(event.target.value)} /></label>
        {scan.date && <div><span className="pu-hint">Fecha</span><b>{scan.date.split('-').reverse().join('/')}</b></div>}
      </div>
      {missing > 0 && <p className="pu-note warn invoice-missing">{missing === 1 ? 'Un renglón no tiene producto' : missing + ' renglones no tienen producto'}: elegí uno, marcalo como nuevo o destildalo.</p>}
      <div className="pu-table-wrap"><table className="pu-table invoice-table">
        <thead><tr><th scope="col"><span className="pos-sr-only">Incluir</span></th><th scope="col">En la factura</th><th scope="col">Producto</th>
          <th scope="col" className="num">Cantidad</th><th scope="col">Costo unitario</th></tr></thead>
        <tbody>{rows.map((row) => {
          const label = row.description || row.code;
          return <tr key={row.key} className={!row.include ? 'off' : !row.picked && !row.create ? 'invalid' : ''}>
            <td><input type="checkbox" checked={row.include} disabled={busy} aria-label={'Incluir ' + label} onChange={(event) => update(row.key, { include: event.target.checked })} /></td>
            <th scope="row">{row.description || '—'}<small>{[row.code, row.detail].filter(Boolean).join(' · ')}</small></th>
            <td data-label="Producto">{row.picked && !row.choosing ? <div className="invoice-match">
              <b>{row.picked.product.name}</b><small>{itemLabel(row.picked.variant)} · {row.picked.variant.sku}
                {row.by === 'barcode' ? ' · por código de barras' : row.by === 'sku' ? ' · por SKU' : row.by === 'name' ? ' · por nombre' : row.by === 'new' ? ' · creado ahora' : ''}</small>
              {row.by !== 'new' && <button type="button" className="pu-link" disabled={busy} onClick={() => update(row.key, { choosing: true })}>Cambiar</button>}</div>
              : row.include && !row.picked && row.create ? <div className="invoice-new">
                <span className="invoice-tag">Producto nuevo</span>
                <input value={row.name} maxLength={160} disabled={busy} aria-label={'Nombre del producto nuevo para ' + label}
                  aria-invalid={!groupId(row.name)} onChange={(event) => update(row.key, { name: event.target.value })} />
                <div className="invoice-new-attrs">
                  <input value={row.size} maxLength={40} disabled={busy} placeholder="Talle" aria-label={'Talle de ' + label} onChange={(event) => update(row.key, { size: event.target.value })} />
                  <input value={row.color} maxLength={40} disabled={busy} placeholder="Color" aria-label={'Color de ' + label} onChange={(event) => update(row.key, { color: event.target.value })} />
                </div>
                <button type="button" className="pu-link" disabled={busy} onClick={() => update(row.key, { create: false })}>Elegir uno existente</button>
              </div>
                : row.include && <div className="invoice-choose">
                  <VariantFinder disabled={busy} chosen={new Set()} label={'Producto para ' + label}
                    onPick={(picked) => update(row.key, { picked, by: 'manual', choosing: false })} />
                  {row.choosing ? <button type="button" className="pu-link" onClick={() => update(row.key, { choosing: false })}>Dejar el anterior</button>
                    : <button type="button" className="pu-link" disabled={busy} onClick={() => update(row.key, { create: true })}>Crearlo como producto nuevo</button>}
                </div>}</td>
            <td data-label="Cantidad" className="num"><input className="qty" inputMode="numeric" value={row.quantity} disabled={!row.include || busy}
              aria-label={'Cantidad de ' + label} onChange={(event) => update(row.key, { quantity: event.target.value.replace(/\D/g, '') })} /></td>
            <td data-label="Costo unitario"><input className="cost" inputMode="decimal" value={row.cost} disabled={!row.include || busy} placeholder="Opcional"
              aria-label={'Costo de ' + label} onChange={(event) => update(row.key, { cost: event.target.value })} /></td>
          </tr>;
        })}</tbody>
      </table></div>
      {groups.length > 0 && <section className="invoice-new-products" aria-labelledby="invoice-new-title">
        <h3 id="invoice-new-title">Productos nuevos ({groups.length})</h3>
        <p className="pu-hint">Se crean con stock 0 al confirmar; el stock entra cuando recibís el pedido. Los renglones con el mismo nombre son variantes de un mismo producto.</p>
        <ul>{groups.map((group) => {
          const extra = extraOf(group.id);
          const variants = quickVariantsFor(group, null).variants;
          const priceInvalid = parsePrice(extra.price) === undefined;
          return <li key={group.id}>
            <div className="invoice-new-name"><b>{group.name}</b>
              <small>{variants.length === 1 && !variants[0].values.length ? 'Sin variantes' : variants.map((item) => item.values.join(' · ')).join(', ')}</small>
              {variants.length > 50 && <small className="warn">Son más de 50 variantes: separalas en dos productos.</small>}</div>
            {categories && categories.length > 0 && <label>Categoría
              <select value={extra.categoryId} disabled={busy} onChange={(event) => setExtra(group.id, { categoryId: event.target.value })}>
                <option value="">Sin categoría</option>
                {categories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select></label>}
            <label>Precio de venta<input inputMode="decimal" value={extra.price} disabled={busy} placeholder="Opcional" aria-invalid={priceInvalid}
              onChange={(event) => setExtra(group.id, { price: event.target.value })} />
              {priceInvalid && <small className="warn">Revisá el precio (ej. 25.000 o 25000,50).</small>}</label>
          </li>;
        })}</ul>
      </section>}
      {unnamed > 0 && <p className="pu-alert" role="alert">Poné un nombre a los productos nuevos que quedaron vacíos.</p>}
      {error && <p className="pu-alert" role="alert">{error}</p>}
      <p className="pu-hint">La lectura puede equivocarse: revisá nombres, talles, cantidades y costos contra la factura. El pedido no se guarda hasta que lo registres.</p>
    </div>}
  </Modal>;
}
