// Barcode scanners type like a very fast keyboard. Some are set up without the final Enter, and some add a
// stray prefix or suffix (a «)» or «]» from a keyboard-layout mismatch). Inputs marked with `data-scanner`
// get both fixed: a fast burst of keys is taken as a scan, cleaned, and its form is submitted on its own.

/** Keeps the code itself: drops symbols stuck before or after it. */
export function cleanScan(value: string) {
  return value.trim().replace(/^[^0-9A-Za-z]+|[^0-9A-Za-z]+$/g, '');
}

/** A burst is a scan when it has enough characters typed faster than a person can. */
export function isScanBurst(times: number[]) {
  if (times.length < 6) return false;
  return (times[times.length - 1] - times[0]) / (times.length - 1) < 35;
}

const setValue = (input: HTMLInputElement, value: string) => {
  if (input.value === value) return;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

let installed = false;

export function installScannerSupport(doc: Document = document) {
  if (installed) return;
  installed = true;
  let target: HTMLInputElement | null = null;
  let times: number[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  doc.addEventListener('keydown', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.hasAttribute('data-scanner')) return;
    if (event.key === 'Enter') {
      // A scanner (or a person) pressed Enter: submit the clean code, not the stray symbols.
      const burst = target === input && isScanBurst(times);
      setValue(input, cleanScan(burst ? input.value.slice(-times.length) : input.value));
      if (burst) input.dataset.scanned = '1';
      times = []; clearTimeout(timer);
      return;
    }
    if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
    const now = performance.now();
    if (target !== input || (times.length && now - times[times.length - 1] > 80)) times = [];
    target = input;
    times.push(now);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const count = times.length;
      const burst = isScanBurst(times);
      times = [];
      if (!burst || doc.activeElement !== input) return;
      // Only the scanned characters, even if something had been typed before.
      const code = cleanScan(input.value.slice(-count));
      if (code.length < 4) return;
      setValue(input, code);
      input.dataset.scanned = '1';
      // Let the screen take the cleaned value, then send it as if Enter had been pressed.
      // Like a real Enter: the field's own handler goes first; if nobody takes it, the form is submitted.
      setTimeout(() => {
        const handled = !input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        if (!handled && input.form) input.form.requestSubmit();
      }, 0);
    }, 120);
  }, true);
}

/** Tells a submit handler whether its input was just filled by a scanner, and clears the mark. */
export function takeScanned(input: HTMLInputElement | null | undefined) {
  if (!input?.dataset.scanned) return false;
  delete input.dataset.scanned;
  return true;
}
