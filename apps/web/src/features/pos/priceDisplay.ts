/** Group a decimal string for display without converting it to a floating-point number; whole amounts drop «,00». */
export function posPrice(value: string) {
  const [whole, fraction] = value.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return fraction === undefined || /^0+$/.test(fraction) ? grouped : grouped + ',' + fraction;
}

/** Pesos read as «$», like on a price tag; other currencies keep their code. */
export function currencyLabel(currency: string | null | undefined) {
  return !currency || currency === 'ARS' ? '$' : currency;
}
