import type { ReactNode } from 'react';
import './filter-bar.css';

/**
 * The same filter bar in every section: a search on top, then chips and small selects.
 * Choosing a chip, an option or a date applies it at once; the text search waits for Enter.
 */
export function FilterBar({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return <div className={'fb ' + className} role="search" aria-label={label}>{children}</div>;
}

/** A search box with its button. `onSearch` runs on Enter or with the button. */
export function FilterSearch({ value, onChange, onSearch, placeholder, label, maxLength = 120, disabled, children }: {
  value: string; onChange: (value: string) => void; onSearch?: () => void; placeholder: string; label: string;
  maxLength?: number; disabled?: boolean; children?: ReactNode;
}) {
  return <div className="fb-query">
    <input type="search" value={value} maxLength={maxLength} aria-label={label} placeholder={placeholder} disabled={disabled} data-scanner=""
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => { if (event.key === 'Enter' && onSearch) { event.preventDefault(); onSearch(); } }} />
    {children}
    {onSearch && <button type="button" className="fb-go" disabled={disabled} onClick={onSearch}>Buscar</button>}
  </div>;
}

/** A row of filters under the search. */
export function FilterRow({ children }: { children: ReactNode }) {
  return <div className="fb-row">{children}</div>;
}

/** Mutually exclusive choices shown at once, like Todos · Con stock · Sin stock. */
export function FilterChips<T extends string>({ label, value, options, onChange, disabled }: {
  label: string; value: T; options: { value: T; label: string; title?: string }[]; onChange: (value: T) => void; disabled?: boolean;
}) {
  return <div className="fb-chips" role="group" aria-label={label}>
    {options.map((option) => <button key={option.value || 'all'} type="button" aria-pressed={value === option.value} title={option.title}
      disabled={disabled} onClick={() => { if (value !== option.value) onChange(option.value); }}>{option.label}</button>)}
  </div>;
}

/** A small select with its label inside the same pill. */
export function FilterSelect({ label, value, onChange, children, disabled }: {
  label: string; value: string; onChange: (value: string) => void; children: ReactNode; disabled?: boolean;
}) {
  return <label className="fb-select">{label}
    <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>{children}</select>
  </label>;
}

/** Two dates, «desde» and «hasta»; each change is applied when it is a valid range (or one side is empty). */
export function FilterDates({ fromDate, toDate, onChange, label = 'Fechas', disabled }: {
  fromDate: string; toDate: string; onChange: (range: { fromDate: string; toDate: string }) => void; label?: string; disabled?: boolean;
}) {
  return <span className="fb-dates" role="group" aria-label={label}>
    <span aria-hidden="true">{label}</span>
    <input type="date" aria-label="Desde" max={toDate || '9999-12-31'} value={fromDate} disabled={disabled}
      onChange={(event) => onChange({ fromDate: event.target.value, toDate })} />
    <span aria-hidden="true">–</span>
    <input type="date" aria-label="Hasta" min={fromDate || undefined} max="9999-12-31" value={toDate} disabled={disabled}
      onChange={(event) => onChange({ fromDate, toDate: event.target.value })} />
  </span>;
}

/** «Quitar filtros», shown only when something is set. */
export function FilterClear({ onClear, disabled }: { onClear: () => void; disabled?: boolean }) {
  return <button type="button" className="fb-clear" disabled={disabled} onClick={onClear}>Quitar filtros</button>;
}
