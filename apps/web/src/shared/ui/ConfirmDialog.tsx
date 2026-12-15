import { useEffect, useId, useRef, type ReactNode } from 'react';
import './confirm-dialog.css';

/** "¿Estás seguro?" before an action that cannot be undone or changes money: a modal the person has to answer. */
export function ConfirmDialog({ open, title, children, confirmLabel, cancelLabel = 'No, volver', busy = false, danger = false, disabled = false, error, onConfirm, onCancel }: {
  open: boolean; title: string; children?: ReactNode; confirmLabel: string; cancelLabel?: string; busy?: boolean; danger?: boolean; disabled?: boolean;
  error?: string; onConfirm: () => void; onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
  }, [open]);
  return <dialog ref={dialog} className={'confirm-dialog' + (danger ? ' danger' : '')} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}>
    <h2 id={titleId}>{title}</h2>
    {children}
    {error && <p className="confirm-dialog-error" role="alert">{error}</p>}
    <div className="confirm-dialog-actions">
      <button type="button" className="confirm-dialog-cancel" autoFocus disabled={busy} onClick={onCancel}>{cancelLabel}</button>
      <button type="button" className="confirm-dialog-ok" disabled={busy || disabled} onClick={onConfirm}>{busy ? 'Un momento…' : confirmLabel}</button>
    </div>
  </dialog>;
}
