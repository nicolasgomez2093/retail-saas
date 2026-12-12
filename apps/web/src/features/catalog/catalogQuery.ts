const catalogPath = '#/productos';
export const catalogPageSize = 25;
export const catalogLastPage = 4001;

const fields = ['q', 'categoryId', 'brandId', 'stock', 'from', 'to', 'sort', 'page'] as const;
type Field = typeof fields[number];
const defaults = { q: '', categoryId: '', brandId: '', stock: '', from: '', to: '', sort: '', page: 1 };
const labels = { q: 'Nombre o SKU', categoryId: 'Categoría', brandId: 'Marca', stock: 'Stock', from: 'Cargados desde', to: 'Cargados hasta', sort: 'Orden', page: 'Página', encoding: 'URL' };

export function isCatalogHash(hash: string) {
  return hash === catalogPath || hash.startsWith(catalogPath + '?');
}

// Matches strings.TrimSpace in Go, including NEXT LINE and excluding BOM.
function trimSearch(value: string) {
  return value.replace(/^[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu, '');
}

function decode(value: string) {
  const decoded = decodeURIComponent(value.replace(/\+/g, ' '));
  // Also rejects isolated UTF-16 surrogates in direct inputs.
  encodeURIComponent(decoded);
  return decoded;
}

function segments(hash: string) {
  const query = hash.slice(catalogPath.length + 1);
  return query ? query.split('&').map((raw) => {
    const separator = raw.indexOf('=');
    const key = separator < 0 ? raw : raw.slice(0, separator);
    const value = separator < 0 ? '' : raw.slice(separator + 1);
    try {
      const name = decode(key);
      const field = fields.find((candidate) => candidate === name);
      return { raw, field, value };
    } catch {
      return { raw, field: 'encoding' as const, value };
    }
  }) : [];
}

function validated(field: Field, value: string) {
  const decoded = decode(value);
  if (field === 'q') {
    const query = trimSearch(decoded);
    if (query.includes('\0') || [...query].length > 160) throw new Error('Usá hasta 160 caracteres y evitá el carácter NUL.');
    return query;
  }
  if (field === 'page') {
    if (!/^[0-9]+$/.test(decoded) || Number(decoded) < 1 || Number(decoded) > catalogLastPage) {
      throw new Error('Ingresá una página entre 1 y 4001.');
    }
    return Number(decoded);
  }
  if (field === 'stock') {
    if (!['', 'in', 'low', 'out'].includes(decoded)) throw new Error('Usá «in» (con stock), «low» (pocas unidades) u «out» (sin stock).');
    return decoded;
  }
  if (field === 'sort') {
    if (decoded !== '' && decoded !== 'newest') throw new Error('El único orden alternativo es «newest».');
    return decoded;
  }
  if (field === 'from' || field === 'to') {
    if (decoded && (!/^\d{4}-\d{2}-\d{2}$/.test(decoded) || new Date(decoded + 'T00:00:00Z').toISOString().slice(0, 10) !== decoded)) {
      throw new Error('Usá una fecha con el formato AAAA-MM-DD.');
    }
    return decoded;
  }
  if (decoded && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(decoded)) {
    throw new Error('El identificador debe ser un UUID canónico.');
  }
  return decoded;
}

export function readCatalogQuery(hash: string) {
  const parsed = segments(hash);
  const values = { ...defaults };
  const errors: { field: Field | 'encoding'; label: string; message: string }[] = [];
  if (parsed.some(({ field }) => field === 'encoding')) {
    errors.push({ field: 'encoding', label: labels.encoding, message: 'Hay nombres de parámetros con codificación inválida.' });
  }
  for (const field of fields) {
    const entries = parsed.filter((segment) => segment.field === field);
    if (!entries.length) continue;
    try {
      const [first, ...rest] = entries.map(({ value }) => validated(field, value));
      if (rest.some((value) => value !== first)) throw new Error('El parámetro aparece con valores diferentes.');
      if (field === 'page') values.page = Number(first);
      else values[field] = String(first);
    } catch (cause) {
      errors.push({ field, label: labels[field], message: cause instanceof URIError
        ? 'La codificación porcentual o UTF-8 es inválida.' : (cause as Error).message });
    }
  }
  if (values.from && values.to && values.from > values.to) {
    errors.push({ field: 'to', label: labels.to, message: 'La fecha Hasta debe ser igual o posterior a la fecha Desde.' });
  }
  return { values, errors, offset: (values.page - 1) * catalogPageSize };
}

// Only replace named fields. Unknown segments and unrelated invalid fields stay verbatim.
export function updateCatalogHash(hash: string, changes: Partial<typeof defaults> & { encoding?: '' }) {
  const kept = segments(hash).filter(({ field }) => !field || !Object.hasOwn(changes, field)).map(({ raw }) => raw);
  for (const field of fields) {
    const value = changes[field];
    if (value !== undefined && value !== defaults[field]) kept.push(field + '=' + encodeURIComponent(String(value)));
  }
  return catalogPath + (kept.length ? '?' + kept.join('&') : '');
}

export type LoadedPreset = '' | 'today' | 'week' | 'month30' | 'thisMonth' | 'custom';
export const loadedPresets: { id: LoadedPreset; label: string }[] = [
  { id: '', label: 'Cualquier fecha' }, { id: 'today', label: 'Hoy' }, { id: 'week', label: 'Últimos 7 días' },
  { id: 'month30', label: 'Últimos 30 días' }, { id: 'thisMonth', label: 'Este mes' }, { id: 'custom', label: 'Elegir fechas' },
];

function minusDays(day: string, days: number) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

/** The load dates of a preset, counted back from «today» (YYYY-MM-DD) and including it. */
export function loadedRange(preset: Exclude<LoadedPreset, 'custom'>, today: string): { from: string; to: string } {
  switch (preset) {
    case '': return { from: '', to: '' };
    case 'today': return { from: today, to: today };
    case 'week': return { from: minusDays(today, 6), to: today };
    case 'month30': return { from: minusDays(today, 29), to: today };
    case 'thisMonth': return { from: today.slice(0, 8) + '01', to: today };
  }
}

/** Which preset the dates in the address correspond to, or «custom». */
export function loadedPreset(from: string, to: string, today: string): LoadedPreset {
  const preset = loadedPresets.find(({ id }) => id !== 'custom' && (() => {
    const range = loadedRange(id as Exclude<LoadedPreset, 'custom'>, today);
    return range.from === from && range.to === to;
  })());
  return preset ? preset.id : 'custom';
}
