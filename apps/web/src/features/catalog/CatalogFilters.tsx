import { useState, type FormEvent } from 'react';
import '../../shared/ui/filter-bar.css';
import { loadedPreset, loadedPresets, loadedRange, type LoadedPreset } from './catalogQuery';

/** Today in the browser's time zone, as YYYY-MM-DD. */
export function localToday() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

const stockOptions = [
  { value: '', label: 'Todos' }, { value: 'in', label: 'Con stock' },
  { value: 'low', label: 'Pocas unidades', title: 'Algún talle o color con 3 unidades o menos' }, { value: 'out', label: 'Sin stock' },
];

/** Stock chips: the first thing to look at. They need a branch, because stock is per branch. */
export function CatalogStockChips({ stock, storeName }: { stock: string; storeName?: string }) {
  return <fieldset className="fb-chips" disabled={!storeName} title={storeName ? undefined : 'Elegí una sucursal arriba para filtrar por stock'}>
    <legend className="pos-sr-only">Stock{storeName ? ' en ' + storeName : ''}</legend>
    {stockOptions.map((option) => <label key={option.value} title={option.title}>
      <input type="radio" name="stock" value={option.value} defaultChecked={stock === option.value} />
      <span>{option.label}</span>
    </label>)}
  </fieldset>;
}

/** Load date, compact; «Elegir fechas» shows two date fields. */
export function CatalogMoreFilters({ from, to }: { from: string; to: string }) {
  const today = localToday();
  const [preset, setPreset] = useState<LoadedPreset>(() => loadedPreset(from, to, today));
  return <>
    <label className="fb-select">Cargados
      <select name="loaded" value={preset} onChange={(event) => setPreset(event.target.value as LoadedPreset)}>
        {loadedPresets.map((entry) => <option key={entry.id} value={entry.id}>{entry.id === '' ? 'Cuando sea' : entry.label}</option>)}
      </select>
    </label>
    {preset === 'custom' && <span className="fb-dates">
      <span aria-hidden="true">Entre</span>
      <input name="from" type="date" aria-label="Cargados desde" max={today} defaultValue={from} />
      <span aria-hidden="true">–</span>
      <input name="to" type="date" aria-label="Cargados hasta" max="9999-12-31" defaultValue={to || today} />
    </span>}
  </>;
}

/** The order of the list, next to the search. */
export function CatalogSort({ sort }: { sort: string }) {
  return <label className="fb-select">Orden
    <select name="sort" defaultValue={sort}>
      <option value="">A-Z</option>
      <option value="newest">Últimos cargados</option>
    </select>
  </label>;
}

/** Reads the extra filters from the submitted form. */
export function extraFiltersFrom(fields: FormData) {
  const preset = String(fields.get('loaded') ?? '') as LoadedPreset;
  const dates = preset === 'custom'
    ? { from: String(fields.get('from') ?? ''), to: String(fields.get('to') ?? '') }
    : loadedRange(preset, localToday());
  return { stock: String(fields.get('stock') ?? ''), sort: String(fields.get('sort') ?? ''), ...dates };
}

/**
 * Applies a filter as soon as it is chosen; the text search still waits for Enter.
 * «Elegir fechas» waits until both dates are filled in.
 */
export function autoApply(event: FormEvent<HTMLFormElement>) {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement || target instanceof HTMLInputElement) || target.name === 'q') return;
  const form = event.currentTarget;
  if (target.name === 'loaded' && target.value === 'custom') return;
  if (target.type === 'date') {
    const from = form.elements.namedItem('from'), to = form.elements.namedItem('to');
    if (!(from instanceof HTMLInputElement && to instanceof HTMLInputElement) || !from.value || !to.value || from.value > to.value) return;
  }
  form.requestSubmit();
}
