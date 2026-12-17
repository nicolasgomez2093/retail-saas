import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, type CatalogPreview, type Product, type ProductPhoto, type ResolvedPrice, type Term, type Variant } from '../../shared/api/client';
import { cleanScan, takeScanned } from '../../shared/scanner';
import { primaryLabel, variantLabel } from '../catalog/quickProduct';
import type { Selected } from '../inventory/InventoryVariantPicker';
import { currencyLabel, posPrice } from './priceDisplay';

const codePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
type Option = { variant: Variant; price?: ResolvedPrice; sellable?: number | null; failed?: boolean };
type Opened = { product: Pick<Product, 'id' | 'name'>; photo?: ProductPhoto; options: Option[] | null };

function problem(cause: unknown) {
  return cause instanceof Error ? cause.message : 'No pudimos buscar productos.';
}

/** Products as a list: tap one, tap the size. Typing filters; a scanned code goes straight to the cart. */
export function SaleProductPicker({ storeId, disabled, onSelect, focusRequest }: {
  storeId: string; disabled: boolean; focusRequest: number;
  onSelect: (selected: Selected) => void | Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [categories, setCategories] = useState<Term[]>([]);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreId = useId();
  const [products, setProducts] = useState<Product[]>([]);
  const [previews, setPreviews] = useState<CatalogPreview[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [opened, setOpened] = useState<Opened | null>(null);
  const [adding, setAdding] = useState(false);
  const generation = useRef(0);
  const unavailable = disabled || adding;

  useEffect(() => {
    let current = true;
    void api.classifications().then(data => { if (current) setCategories(data.categories); }).catch(() => undefined);
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (focusRequest && window.matchMedia('(min-width: 901px)').matches) input.current?.focus();
  }, [focusRequest]);

  function load(text: string, category: string | null, offset = 0) {
    const ticket = ++generation.current;
    setLoading(true);
    setError('');
    // Only what can be sold now, also when searching.
    void api.products(text, offset, category ? { categoryId: category, brandId: null } : undefined, storeId, { stock: 'in' }).then(page => {
      if (ticket !== generation.current) return;
      setProducts(previous => offset ? [...previous, ...page.items] : page.items);
      setPreviews(previous => offset ? [...previous, ...(page.previews ?? [])] : page.previews ?? []);
      setHasMore(page.hasMore);
    }).catch(cause => {
      if (ticket === generation.current) setError(problem(cause));
    }).finally(() => {
      if (ticket === generation.current) setLoading(false);
    });
  }

  // Typing filters after a short pause, so a scanner's burst of keys never fires a search per letter.
  useEffect(() => {
    const handle = window.setTimeout(() => load(query.trim(), categoryId), query ? 280 : 0);
    return () => window.clearTimeout(handle);
    // load reads only the arguments it is given.
  }, [query, categoryId, storeId]);

  async function addVariant(product: Pick<Product, 'id' | 'name'>, variant: Variant, photo?: ProductPhoto) {
    setAdding(true);
    try {
      await onSelect({ id: variant.id, sku: variant.sku, product: product.name, size: primaryLabel(variant), color: variant.color,
        photoURL: photo ? api.productPhotoURL(product.id, photo.id) : undefined });
    } finally {
      setAdding(false);
    }
  }

  async function addCode(code: string) {
    const match = await api.barcode(code);
    const photoId = previews.find(preview => preview.productId === match.product.id)?.photoId;
    await onSelect({ id: match.variant.id, sku: match.variant.sku, product: match.product.name,
      size: primaryLabel(match.variant), color: match.variant.color,
      photoURL: photoId ? api.productPhotoURL(match.product.id, photoId) : undefined });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = input.current;
    if (!field || unavailable) return;
    const scanned = takeScanned(field);
    const code = cleanScan(field.value);
    if (!codePattern.test(code)) return;
    // Enter on a code (scanner or typed) adds that item; a word that is not a code keeps filtering.
    setAdding(true);
    setError('');
    void addCode(code).then(() => {
      setQuery('');
      field.value = '';
    }).catch(cause => {
      if (cause instanceof ApiError && cause.status === 404) {
        if (scanned) setError('No encontramos el código ' + code + '.');
        else if (sellableProducts.length === 1) void openProduct(sellableProducts[0]);
      } else setError(problem(cause));
    }).finally(() => {
      setAdding(false);
      requestAnimationFrame(() => field.focus());
    });
  }

  async function openProduct(product: Pick<Product, 'id' | 'name'>) {
    if (unavailable) return;
    if (opened?.product.id === product.id) { setOpened(null); return; }
    setOpened({ product, options: null });
    setError('');
    try {
      const detail = await api.product(product.id);
      const photo = detail.images?.find(image => image.primary) ?? detail.images?.[0];
      const variants = detail.variants.filter(item => item.status === 'active');
      const options = await Promise.all(variants.map(async variant => {
        try {
          const [price, stock] = await Promise.all([api.resolvePrice(storeId, variant.id), api.existence(storeId, variant.id)]);
          return { variant, price, sellable: stock.item.sellable };
        } catch {
          return { variant, failed: true };
        }
      }));
      const ready = options.filter(option => canAdd(option));
      // A product with a single size goes straight to the cart.
      if (options.length === 1 && ready.length === 1) {
        setOpened(null);
        await addVariant(detail.product, options[0].variant, photo);
        return;
      }
      setOpened(current => current?.product.id === product.id ? { product: detail.product, photo, options } : current);
    } catch (cause) {
      setOpened(null);
      setError(problem(cause));
    }
  }

  // The server counts stock anywhere in the branch (a back room too); here only units that can be sold count.
  const sellableProducts = products.filter(product => {
    const preview = previews.find(entry => entry.productId === product.id);
    return !(preview?.stockReadable && (preview.available ?? 0) <= 0);
  });
  useEffect(() => {
    if (!loading && hasMore && sellableProducts.length < 12) load(query.trim(), categoryId, products.length);
    // Fill the list when a page brought mostly products with stock only in the back room.
  }, [loading, hasMore, sellableProducts.length]);

  const priced = (option: Option) => option.price?.amount != null;
  function canAdd(option: Option) {
    return option.failed || priced(option) && (option.sellable ?? 0) > 0;
  }

  const extraCategory = categories.slice(6).find(category => category.id === categoryId);

  function card(product: Product) {
    const preview = previews.find(entry => entry.productId === product.id);
    const available = preview?.stockReadable ? preview.available ?? 0 : null;
    const price = preview?.minPrice == null ? null : currencyLabel(preview.currency) + ' ' + posPrice(preview.minPrice);
    const isOpen = opened?.product.id === product.id;
    const soldOut = available === 0;
    const category = categories.find(entry => entry.id === product.categoryId)?.name;
    return <li key={product.id} className="sale-card-cell" data-open={isOpen || undefined}>
      <button type="button" className="sale-card" aria-expanded={isOpen} disabled={unavailable} data-soldout={soldOut || undefined}
        onClick={() => void openProduct(product)}>
        {preview?.photoId ? <img className="sale-card-photo" src={api.productPhotoURL(product.id, preview.photoId)} loading="lazy" alt="" />
          : <span className="sale-card-photo none" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12V4h8l10 10-8 8zM7.5 7.5h.01" /></svg></span>}
        <span className="sale-card-name">{product.name}</span>
        <span className="sale-card-left" data-tone={available === null ? undefined : soldOut ? 'out' : available <= 3 ? 'low' : undefined}>
          {[category, available === null ? 'stock sin verificar' : soldOut ? 'sin stock' : 'quedan ' + available].filter(Boolean).join(' · ')}</span>
        <span className="sale-card-price" data-none={price ? undefined : true}>{price ? price + (preview?.maxPrice && preview.maxPrice !== preview.minPrice ? ' o más' : '') : 'Sin precio'}</span>
      </button>
      {isOpen && opened && sizes(opened)}
    </li>;
  }

  function sizes(target: Opened) {
    return <div className="sale-sizes">
      <span className="sale-sizes-head">Elegí el talle</span>
      {!target.options ? <p role="status">Buscando talles…</p> : !target.options.length ? <p>Este producto no tiene talles activos.</p> :
        // Only sizes that can be sold: one without stock is not listed.
        !target.options.some(option => option.failed || (option.sellable ?? 0) > 0) ? <p>No queda stock de ningún talle.</p> :
        <div className="sale-size-grid">
          {target.options.filter(option => option.failed || (option.sellable ?? 0) > 0).map(option => {
            const ok = canAdd(option);
            const left = option.sellable ?? 0;
            const label = variantLabel(option.variant) || option.variant.sku;
            const ownPrice = priced(option) && option.price!.amount !== previews.find(entry => entry.productId === target.product.id)?.minPrice;
            return <button key={option.variant.id} type="button" className="sale-size" disabled={unavailable || !ok}
              data-tone={!ok ? 'out' : left <= 3 && !option.failed ? 'low' : undefined}
              onClick={() => { setOpened(null); void addVariant(target.product, option.variant, target.photo); }}>
              <b>{label}</b>
              <span>{option.failed ? 'sin verificar' : !priced(option) ? 'sin precio' : left <= 0 ? 'no hay' : 'quedan ' + left}</span>
              {ownPrice && <span>{currencyLabel(option.price!.currency)} {posPrice(option.price!.amount!)}</span>}
            </button>;
          })}
        </div>}
    </div>;
  }

  return <div className="sale-picker">
    <form className="sale-search" role="search" onSubmit={submit}>
      <label>
        <span className="pos-sr-only">Buscar producto o pasar el código</span>
        <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
        <input ref={input} name="posQuery" type="search" data-scanner="" autoComplete="off" maxLength={160}
          placeholder="Escribí el nombre o pasá el código" value={query} readOnly={unavailable}
          onChange={event => setQuery(event.target.value)} />
      </label>
    </form>
    {categories.length > 0 && <div className="sale-categories" role="group" aria-label="Categorías">
      <button type="button" aria-pressed={!categoryId} onClick={() => { setCategoryId(null); setMoreOpen(false); }}>Todo</button>
      {categories.slice(0, 6).map(category => <button key={category.id} type="button" aria-pressed={categoryId === category.id}
        onClick={() => setCategoryId(categoryId === category.id ? null : category.id)}>{category.name}</button>)}
      {categories.length > 6 && <button type="button" className="sale-more-toggle" aria-expanded={moreOpen} aria-controls={moreId}
        aria-pressed={Boolean(extraCategory)} onClick={() => setMoreOpen(open => !open)}>
        {extraCategory ? extraCategory.name : 'Más'}<span className="pos-sr-only"> categorías</span>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d={moreOpen ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'} /></svg>
      </button>}
    </div>}
    {/* The rest of the categories open under the row as the same chips, not as a native list. */}
    {moreOpen && categories.length > 6 && <div id={moreId} className="sale-more-panel" role="group" aria-label="Más categorías">
      {categories.slice(6).map(category => <button key={category.id} type="button" aria-pressed={categoryId === category.id}
        onClick={() => { setCategoryId(categoryId === category.id ? null : category.id); setMoreOpen(false); }}>{category.name}</button>)}
    </div>}
    {opened && !sellableProducts.some(product => product.id === opened.product.id) && <div className="sale-sizes-alone">
      <div className="sale-sizes-title"><b>{opened.product.name}</b><button type="button" className="sale-x" aria-label="Cerrar talles" onClick={() => setOpened(null)}>×</button></div>
      {sizes(opened)}</div>}
    {error && <p role="alert" className="sale-picker-error">{error}</p>}
    {loading && !sellableProducts.length && <p role="status" className="sale-picker-note">Buscando productos…</p>}
    {!loading && !sellableProducts.length && !error && <p className="sale-picker-note">
      {query ? 'No hay productos con stock que coincidan con «' + query.trim() + '». Probá con otra palabra o pasá el código.' : 'No hay productos con stock en esta sucursal.'}</p>}
    <ul className="sale-grid" aria-label="Productos" aria-busy={loading}>
      {sellableProducts.map(card)}
    </ul>
    {hasMore && <button type="button" className="sale-more" disabled={loading}
      onClick={() => load(query.trim(), categoryId, products.length)}>{loading ? 'Cargando…' : 'Ver más productos'}</button>}
  </div>;
}

