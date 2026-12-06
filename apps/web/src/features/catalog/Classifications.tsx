import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type ClassificationKind, type Classifications, type ClassificationIDs, type Term } from '../../shared/api/client';

export type ClassificationReadStates = Record<ClassificationKind, 'loading' | 'ready' | 'error' | 'denied'>;
export type CreateClassification = (kind: ClassificationKind, name: string) => Promise<Term>;
export function ClassificationFields({ values, current, filtering = false, states, onRetry, onCreate }: {
  values: Classifications;
  current?: ClassificationIDs;
  filtering?: boolean;
  states?: ClassificationReadStates;
  onRetry?: (kind: ClassificationKind, button: HTMLButtonElement) => void;
  /** When given, the field offers to create a category or brand right there, without leaving the form. */
  onCreate?: CreateClassification;
}) {
  return <>{(['categories', 'brands'] as const).map(kind => <ClassificationField key={kind} kind={kind} values={values[kind]}
    current={current} filtering={filtering} state={states?.[kind] ?? 'ready'} onRetry={onRetry} onCreate={onCreate} />)}</>;
}

function ClassificationField({ kind, values, current, filtering, state, onRetry, onCreate }: {
  kind: ClassificationKind; values: Term[]; current?: ClassificationIDs; filtering: boolean;
  state: ClassificationReadStates[ClassificationKind];
  onRetry?: (kind: ClassificationKind, button: HTMLButtonElement) => void; onCreate?: CreateClassification;
}) {
  const field = kind === 'categories' ? 'categoryId' : 'brandId';
  const label = kind === 'categories' ? 'Categoría' : 'Marca';
  const plural = kind === 'categories' ? 'categorías' : 'marcas';
  const unavailable = state === 'error' || state === 'denied';
  const empty = state === 'loading' ? 'Consultando ' + plural + '…' : unavailable ? label + ' no disponible'
    : !values.length ? 'Sin ' + plural : filtering ? 'Todas' : 'Sin ' + label.toLowerCase();
  const select = useRef<HTMLSelectElement>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState('');
  const canCreate = Boolean(onCreate) && !filtering && state === 'ready';

  // Choose the new term once its option is on the list; the change event lets the form mark itself as edited.
  useEffect(() => {
    const element = select.current;
    if (!created || !element || !values.some(term => term.id === created)) return;
    element.value = created;
    element.dispatchEvent(new Event('change', { bubbles: true }));
    setCreated('');
  }, [created, values]);

  async function create() {
    const name = draft.trim();
    if (!onCreate || busy || !name) return;
    const existing = values.find(term => term.name.trim().toLowerCase() === name.toLowerCase());
    if (existing) { setCreated(existing.id); setAdding(false); setDraft(''); setError(''); return; }
    setBusy(true);
    setError('');
    try {
      const term = await onCreate(kind, name);
      setCreated(term.id);
      setAdding(false);
      setDraft('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos crear la ' + label.toLowerCase() + '.');
    } finally {
      setBusy(false);
    }
  }

  const fieldLabel = <label>{label}
    <select ref={select} name={field} defaultValue={current?.[field] ?? ''}>
      <option value="">{empty}</option>
      {values.map(term => <option key={term.id} value={term.id}>{term.name}</option>)}
    </select>
    {unavailable && <span className="auxiliary-status"><span>{state === 'denied' ? 'No tenés permiso para consultar ' + plural + '.' : 'Consulta no disponible. Podés continuar sin cambiar este dato.'}</span>
      {state === 'error' && onRetry && <button type="button" onClick={event => onRetry(kind,event.currentTarget)}>Reintentar {plural}</button>}</span>}
  </label>;
  // Filters and read-only forms keep the plain field, so their grids do not change.
  if (!onCreate || filtering) return fieldLabel;
  return <div className="classification-field">
    {fieldLabel}
    {canCreate && !adding && <button type="button" className="classification-add" onClick={() => { setAdding(true); setError(''); }}>
      ＋ Nueva {label.toLowerCase()}</button>}
    {canCreate && adding && <div className="classification-new" role="group" aria-label={'Nueva ' + label.toLowerCase()}>
      <input aria-label={'Nombre de la nueva ' + label.toLowerCase()} value={draft} maxLength={120} autoFocus disabled={busy}
        placeholder={kind === 'categories' ? 'Ej. Remeras' : 'Ej. Levi\'s'}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          // Enter must not submit the product form around this field.
          if (event.key === 'Enter') { event.preventDefault(); void create(); }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setAdding(false); setDraft(''); setError(''); }
        }} />
      <button type="button" disabled={busy || !draft.trim()} onClick={() => void create()}>{busy ? 'Agregando…' : 'Agregar'}</button>
      <button type="button" className="button-secondary" disabled={busy} onClick={() => { setAdding(false); setDraft(''); setError(''); }}>Cancelar</button>
      {error && <p role="alert">{error}</p>}
    </div>}
  </div>;
}

export function ClassificationSummary({ values, product }: { values: Classifications; product: ClassificationIDs }) {
  const category = values.categories.find((term) => term.id === product.categoryId);
  const brand = values.brands.find((term) => term.id === product.brandId);
  if (!category && !brand) return null;
  return <p>{[category?.name, brand?.name].filter(Boolean).join(' · ')}</p>;
}

const labels = {
  categories: { heading: 'Categorías', plural: 'categorías', create: 'Nueva categoría', edit: 'Editar categoría', saved: 'Categoría guardada.', example: 'Ej. Remeras, Jeans, Accesorios' },
  brands: { heading: 'Marcas', plural: 'marcas', create: 'Nueva marca', edit: 'Editar marca', saved: 'Marca guardada.', example: 'Ej. el nombre de la marca' },
};

export function ClassificationEditor({ kind, values, onSaved }: {
  kind: ClassificationKind;
  values: Term[];
  onSaved: (kind: ClassificationKind, term: Term) => void;
}) {
  const [selected, setSelected] = useState<Term | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const label = labels[kind];

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const name = String(new FormData(form).get('name')).trim();
    setMessage('');
    setError('');
    setBusy(true);
    try {
      const term = await api.saveClassification(kind, name, selected?.id);
      onSaved(kind, term);
      form.reset();
      setSelected(null);
      setMessage(label.saved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos guardar el cambio.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label={label.heading} className="classification-editor">
      <form key={selected?.id ?? 'new'} aria-label={selected ? label.edit : label.create} onSubmit={(event) => void save(event)}>
        <label>{selected ? label.edit + ' «' + selected.name + '»' : label.create}
          <span className="classification-editor-row">
            <input name="name" maxLength={120} defaultValue={selected?.name} required disabled={busy} autoFocus={Boolean(selected)}
              placeholder={selected ? undefined : label.example} />
            <button disabled={busy}>{selected ? 'Guardar' : 'Agregar'}</button>
            {selected && <button type="button" className="button-secondary" disabled={busy} onClick={() => { setSelected(null); setError(''); }}>Cancelar</button>}
          </span>
        </label>
      </form>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {values.length > 0 ? <>
        <p className="classification-editor-hint">{values.length} {label.plural}. Tocá una para cambiarle el nombre.</p>
        <ul className="classification-chips">{values.map((term) => (
          <li key={term.id}>
            <button type="button" disabled={busy} aria-pressed={selected?.id === term.id} aria-label={'Editar ' + term.name} onClick={() => {
              setSelected(term);
              setMessage('');
              setError('');
            }}>{term.name}<span aria-hidden="true">✎</span></button>
          </li>
        ))}</ul>
      </> : <p className="classification-editor-hint">Todavía no hay {label.plural}.</p>}
    </section>
  );
}
