import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Puts a screen's status or main actions on the page title line, like the approved design. */
export function HeadSlot({ id, show, children }: { id: 'workspace-head-status' | 'workspace-head-actions'; show: boolean; children: ReactNode }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => { setTarget(document.getElementById(id)); }, [id]);
  return show && target ? createPortal(children, target) : null;
}
