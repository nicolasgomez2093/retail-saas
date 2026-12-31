import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, useId } from 'react';
import { createPortal } from 'react-dom';
import { HeadSlot } from '../../shared/ui/HeadSlot';
import { api, ApiError, type CashRegisters, type Customer, type PaymentAdjustments, type Reservation, type Sale, type SaleInput, type SalePayment, type SalePaymentMethod, type SaleTicket, type Seller, type StockLocation, type Store, type WholesaleSettings } from '../../shared/api/client';
import { decimalInput, decimalText, minorUnits } from '../../shared/lib/decimal';
import type { Selected } from '../inventory/InventoryVariantPicker';
import { SaleProductPicker } from './SaleProductPicker';
import { CustomerPicker, WholesaleTag } from './CustomerPicker';
import { Reservations } from './Reservations';
import { Receivables } from './Receivables';
import { paymentLabels, paymentMethods, SalePaymentBreakdown } from './SalePayments';
import { SalesHistory } from './SalesHistory';
import { SellerPicker } from './SellerPicker';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { routeHref } from '../../app/routes';
import { currencyLabel, posPrice } from './priceDisplay';
import { cartTotals, lineTotal, validAdjustment, validDiscount, validQuantity } from './cartMath';
import './pos-cart.css';
import './sale.css';

// available: units that can be sold from the sale's location when the line was added (undefined when it could not be read).
type CartLine = Selected & { quantity: string; price: string | null; discountPercent?: string; available?: number };
type ManualAdjustment = { mode: 'discount' | 'surcharge'; value: string };

/** «Justo» plus the next round amounts a customer usually hands over (in minor units). */
const wholeMoney = (minor: bigint) => '$ ' + (minor / 100n).toLocaleString('es-AR');
type SalePaymentInput = { cashReceived: string } | { payments: (SalePayment & { cashReceived?: string })[]; onCredit?: true };
/** credit: what the sale being corrected used of its customer's balance, available again for the correction. */
type Editing = { saleId: string; number: string; credit?: { customerId: string; amount: string } };
type SavedCart = { cart: CartLine[]; customer: Customer | null; manualAdjustment: ManualAdjustment | null; editing?: Editing | null; n?: number };
/** Another customer's cart, set aside while this one is served. */
type CartTab = { id: string; n: number; cart: CartLine[]; customer: Customer | null; manualAdjustment: ManualAdjustment | null;
  editing: Editing | null; sellerId: string; reservation: Reservation | null };
const maxCarts = 6;
function readTabs(key: string): CartTab[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!Array.isArray(value)) return [];
    return (value as CartTab[]).filter((tab) => tab && typeof tab.id === 'string' && typeof tab.n === 'number' && Array.isArray(tab.cart)
      && (tab.cart.length > 0 || tab.reservation)).slice(0, maxCarts - 1);
  } catch {
    return [];
  }
}
const freeNumber = (tabs: { n: number }[]) => { let n = 1; while (tabs.some((tab) => tab.n === n)) n++; return n; };
const tabUnits = (cart: CartLine[]) => cart.reduce((units, line) => units + (validQuantity(line.quantity) ? Number(line.quantity) : 0), 0);
function readSavedCart(key: string): SavedCart | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!value || typeof value !== 'object' || !Array.isArray((value as SavedCart).cart)) return null;
    const saved = value as SavedCart;
    const cart = saved.cart.filter((line) => line && typeof line.id === 'string' && typeof line.product === 'string' && typeof line.quantity === 'string');
    return cart.length ? { cart, customer: saved.customer ?? null, manualAdjustment: saved.manualAdjustment ?? null, editing: saved.editing ?? null, n: saved.n } : null;
  } catch {
    return null;
  }
}
function onlyLeft(item: string, units: number) {
  return units === 1 ? 'De ' + item + ' queda 1 sola.' : 'De ' + item + ' quedan ' + units + '.';
}
function quickBills(due: bigint) {
  const result = [due];
  for (const step of [1000n, 2000n, 5000n, 10000n, 20000n].map(value => value * 100n)) {
    const next = (due + step - 1n) / step * step;
    if (next > due && !result.includes(next)) result.push(next);
    if (result.length === 4) break;
  }
  return result;
}
const percentText = (percent: number) => (percent > 0 ? '+' : '−') + Math.abs(percent) + ' %';
type PaymentField = 'cash' | 'allocations' | 'customer' | 'method';

class PaymentIssue extends Error {
  constructor(message: string, readonly field: PaymentField, readonly missing?: bigint, readonly allocationMethod?: SalePaymentMethod) {
    super(message);
  }
}

function readCash(raw: string, required: bigint, shortfallMessage: string) {
  let amount: string;
  try {
    amount = decimalInput(raw);
  } catch (cause) {
    throw new PaymentIssue(cause instanceof Error ? cause.message : 'Ingresá el efectivo recibido.', 'cash');
  }
  const difference = minorUnits(amount) - required;
  if (difference < 0n) throw new PaymentIssue(shortfallMessage, 'cash', -difference);
  return { amount, difference };
}

type SaleAttempt = { input: SaleInput; key: string };
type CheckoutMethod = SalePaymentMethod | 'mixed' | 'creditSale';

export function PointOfSale({ stores, settingsRevision, historyRevision, onSold, onOperationPending, view, favoriteScope, customerAccounts, onCartChanged, active = true }: {
  active?: boolean;
  onCartChanged: (storeId: string, summary: { units: number; total: string }) => void;
  customerAccounts: boolean;
  favoriteScope: [tenantId: string, userId: string];
  stores: Store[]; settingsRevision: number; historyRevision: number; onSold: () => void; view: 'checkout' | 'history' | 'customers';
  onOperationPending: (pending: boolean, origin: 'vender' | 'ventas' | 'clientes') => void;
}) {
  const [selected, setSelected] = useState('');
  const [pending, setPending] = useState(false);
  const picked = stores.some((store) => store.id === selected) ? selected : stores[0]?.id;
  const storeId = pending && selected ? selected : picked;
  if (!storeId) return null;

  const storeKey = JSON.stringify([...favoriteScope, storeId]);
  return <StorePOS key={storeKey} cartKey={'retail:pos-cart:v1:' + storeKey} storeId={storeId} stores={stores} onStore={setSelected} onSold={onSold}
    settingsRevision={settingsRevision} historyRevision={historyRevision} view={view} active={active} customerAccounts={customerAccounts} onCartChanged={onCartChanged}
    onPending={(locked, origin = 'vender') => {
      setSelected(storeId);
      setPending(locked);
      onOperationPending(locked, origin);
    }} />;
}

function StorePOS({ cartKey, storeId, stores, onStore, onSold, settingsRevision, historyRevision, onPending, view, customerAccounts, onCartChanged, active }: {
  active: boolean; cartKey: string;
  onCartChanged: (storeId: string, summary: { units: number; total: string }) => void;
  customerAccounts: boolean;
  storeId: string; stores: Store[]; onStore: (id: string) => void; onSold: () => void;
  settingsRevision: number; historyRevision: number; view: 'checkout' | 'history' | 'customers';
  onPending: (pending: boolean, origin?: 'vender' | 'ventas' | 'clientes') => void;
}) {
  const instanceId = useId();
  const [registers, setRegisters] = useState<CashRegisters | null>(null);
  const [allLocations, setAllLocations] = useState<StockLocation[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [locationId, setLocationId] = useState('');
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [compactPane, setCompactPane] = useState<'products' | 'transaction'>('products');
  const catalogScroll = useRef(0);
  const checkoutHeading = useRef<HTMLHeadingElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const cartHeading = useRef<HTMLHeadingElement>(null);
  const [saved] = useState(() => readSavedCart(cartKey));
  const [cart, setCart] = useState<CartLine[]>(() => saved?.cart ?? []);
  // Several customers at once: the carts set aside wait in tabs (kept in this browser like the current one).
  const tabsKey = cartKey + ':tabs';
  const [others, setOthers] = useState<CartTab[]>(() => readTabs(tabsKey));
  const [tabNumber, setTabNumber] = useState(() => saved?.n && !others.some((tab) => tab.n === saved.n) ? saved.n : freeNumber(others));
  const [tabId, setTabId] = useState<string>(() => crypto.randomUUID());
  useEffect(() => {
    try {
      if (others.length) localStorage.setItem(tabsKey, JSON.stringify(others));
      else localStorage.removeItem(tabsKey);
    } catch {
      // Without browser storage the tabs still work until a reload.
    }
  }, [others, tabsKey]);
  // Correcting a sale already charged (owner): the cart holds it, and charging replaces it keeping its number.
  const [editing, setEditing] = useState<Editing | null>(() => saved?.editing ?? null);
  const [editConfirm, setEditConfirm] = useState<SaleAttempt | null>(null);
  const [searchFocus, setSearchFocus] = useState(1);
  const [pickerKey, setPickerKey] = useState(0);
  // Coming back to Vender reloads the products: stock may have changed in another screen meanwhile.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) setPickerKey((value) => value + 1);
    wasActive.current = active;
  }, [active]);
  const [toast, setToast] = useState('');
  const [toastKey, setToastKey] = useState(0);
  useEffect(() => {
    if (!toast) return;
    const handle = window.setTimeout(() => setToast(''), 2600);
    return () => window.clearTimeout(handle);
  }, [toast, toastKey]);
  function notify(text: string) { setToast(text); setToastKey(value => value + 1); }
  const [discountOpen, setDiscountOpen] = useState(false);
  const [paySlot, setPaySlot] = useState<HTMLDivElement | null>(null);
  const wide = useWide();
  const [confirmClear, setConfirmClear] = useState(false);
  const [reserving, setReserving] = useState(false);
  const [reserveUntil, setReserveUntil] = useState('');
  const [reserveBusy, setReserveBusy] = useState(false);
  const [reserveError, setReserveError] = useState('');
  const reserveKey = useRef(crypto.randomUUID());
  const [reservationsOpen, setReservationsOpen] = useState(false);
  const [depositFor, setDepositFor] = useState('');
  const [activeReservations, setActiveReservations] = useState(0);
  const returnLockedRef = useRef(false);
  const [historyTab, setHistoryTab] = useState<'sales' | 'reservations'>('sales');
  // «Ver reservas» from Inicio lands here with the panel open.
  useEffect(() => {
    if (active && view === 'checkout' && /[?&]reservas=1/.test(window.location.hash)) {
      setReservationsOpen(true);
      window.history.replaceState(window.history.state, '', window.location.hash.replace(/[?&]reservas=1/, ''));
    }
  }, [active, view]);
  // «Ver venta» and «Ver reserva» from Caja land in Ventas with that sale or tab open. An unfinished exchange stays put.
  const [linkedSale, setLinkedSale] = useState<{ number: string } | null>(null);
  useEffect(() => {
    if (!active || view !== 'history') return;
    const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
    const number = params.get('venta') ?? '';
    const reservations = params.get('reservas') === '1';
    if (!/^\d{1,9}$/.test(number) && !reservations) return;
    window.history.replaceState(window.history.state, '', routeHref('ventas'));
    if (returnLockedRef.current) return;
    if (reservations) setHistoryTab('reservations');
    else { setHistoryTab('sales'); setLinkedSale({ number }); }
  }, [active, view]);
  useEffect(() => {
    if (!active) return;
    let current = true;
    void api.reservations(storeId, 'ACTIVE', 0).then(page => { if (current) setActiveReservations(page.items.length); }).catch(() => undefined);
    return () => { current = false; };
  }, [active, storeId, historyRevision]);
  const [tillCash, setTillCash] = useState('');
  const [tillRegister, setTillRegister] = useState('');
  const [tillBusy, setTillBusy] = useState(false);
  const [tillError, setTillError] = useState('');
  const tillKey = useRef(crypto.randomUUID());
  const [method, setMethod] = useState<CheckoutMethod>('cash');
  const [customer, setCustomer] = useState<Customer | null>(() => saved?.customer ?? null);
  const [choosingCustomer, setChoosingCustomer] = useState(false);
  // Active sellers of the commerce; when there are any, every sale names one. Chosen again for each sale.
  const [sellers, setSellers] = useState<Seller[]>([]);
  const [sellerId, setSellerId] = useState('');
  const loadSellers = useRef(() => {});
  loadSellers.current = () => {
    void api.sellers().then((list) => {
      const active = list.items.filter((item) => item.status === 'active');
      setSellers(active);
      setSellerId((current) => active.some((item) => item.id === current) ? current : '');
    }).catch(() => undefined);
  };
  useEffect(() => {
    loadSellers.current();
    const refresh = () => { if (document.visibilityState === 'visible') loadSellers.current(); };
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, []);
  const [manualAdjustment, setManualAdjustment] = useState<ManualAdjustment | null>(() => saved?.manualAdjustment ?? null);
  // The hand-made discount or surcharge stays open while it is being typed; only the seller closes it.
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  const [methodAdjustments, setMethodAdjustments] = useState<Partial<PaymentAdjustments>>({});
  const [wholesale, setWholesale] = useState<WholesaleSettings>({ cashPercent: 0, minUnits: 0 });
  const [markWholesale, setMarkWholesale] = useState(true);
  const [discountLine, setDiscountLine] = useState('');
  const [allocations, setAllocations] = useState<Partial<Record<SalePaymentMethod, string>>>({});
  const [tender, setTender] = useState('');
  // The balance in favour of who buys, asked when charging, and whether it is being used.
  const [credit, setCredit] = useState<{ holder: string; balance: bigint } | null>(null);
  const [useCredit, setUseCredit] = useState(false);
  const [creditCheck, setCreditCheck] = useState(0);
  const [sale, setSale] = useState<Sale | null>(null);
  const [announceSale, setAnnounceSale] = useState(false);
  const [ticket, setTicket] = useState<{ data: SaleTicket; Dialog: typeof import('./TicketDialog').TicketDialog } | null>(null);
  const ticketOpener = useRef<HTMLButtonElement | null>(null);
  const [ticketBusy, setTicketBusy] = useState(false);
  const [ticketError, setTicketError] = useState('');
  const ticketGeneration = useRef(0);
  useLayoutEffect(() => {
    ticketGeneration.current++; setTicket(null); setTicketError(''); setTicketBusy(false);
  }, [active, view]);
  const [busy, setBusy] = useState(false);
  const [paymentIssue, setPaymentIssue] = useState<PaymentIssue | null>(null);
  const [rejection, setRejection] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [collectionLocked, setCollectionLocked] = useState(false);
  const [reservationLocked, setReservationLocked] = useState(false);
  const [returnLocked, setReturnLocked] = useState(false);
  const [reservation, setReservation] = useState<Reservation | null>(null);
  // The cart survives a reload (F5) or a closed tab: it is kept in this browser until it is sold, put aside or emptied.
  useEffect(() => {
    try {
      if (cart.length && !reservation) localStorage.setItem(cartKey, JSON.stringify({ cart, customer, manualAdjustment, editing, n: tabNumber }));
      else localStorage.removeItem(cartKey);
    } catch {
      // Without browser storage the cart still works; it just does not survive a reload.
    }
  }, [cart, customer, manualAdjustment, reservation, cartKey, editing, tabNumber]);
  const [error, setError] = useState('');
  type SetupRead = { status: 'loading' | 'ready' | 'error' | 'denied' | 'session'; message?: string };
  const [setup, setSetup] = useState<{ cash: SetupRead; locations: SetupRead }>({ cash: { status: 'loading' }, locations: { status: 'loading' } });
  const [setupAttempt, setSetupAttempt] = useState(0);
  const attempt = useRef<SaleAttempt | null>(null);
  const confirming = useRef(false);
  const retryButton = useRef<HTMLButtonElement>(null);
  const rejectionNotice = useRef<HTMLParagraphElement>(null);

  useLayoutEffect(() => {
    if (!active) return;
    let current = true;
    setSetup({ cash: { status: 'loading' }, locations: { status: 'loading' } });
    function failure(resource: 'cash' | 'locations', cause: unknown) {
      if (!current) return;
      const status = cause instanceof ApiError ? cause.status : 0;
      const state: SetupRead = status === 401 ? { status: 'session', message: 'La sesión venció. Volvé a iniciar sesión.' }
        : status === 403 ? { status: 'denied', message: resource === 'cash' ? 'No tenés permiso para consultar caja.' : 'No tenés permiso para consultar ubicaciones.' }
        : { status: 'error', message: resource === 'cash' ? 'No pudimos consultar las cajas.' : 'No pudimos consultar las ubicaciones.' };
      setSetup(previous => ({ ...previous, [resource]: state }));
    }
    void api.cashRegisters(storeId).then(cash => {
      if (!current) return;
      setRegisters(cash); setSetup(previous => ({ ...previous, cash: { status: 'ready' } }));
    }).catch(cause => failure('cash', cause));
    void api.paymentAdjustments().then(values => { if (current) setMethodAdjustments(values); }).catch(() => { if (current) setMethodAdjustments({}); });
    void api.wholesaleSettings().then(values => { if (current) setWholesale(values); }).catch(() => undefined);
    void api.locations(storeId).then(stock => {
      if (!current) return;
      setAllLocations(stock.items); setSetup(previous => ({ ...previous, locations: { status: 'ready' } }));
    }).catch(cause => failure('locations', cause));
    return () => { current = false; };
  }, [active, storeId, settingsRevision, setupAttempt]);

  useLayoutEffect(() => {
    const heading = resultHeading.current;
    if (sale && heading?.getClientRects().length) heading.focus();
  }, [sale]);

  useLayoutEffect(() => {
    if (busy || view !== 'checkout') return;
    const target = uncertain ? retryButton.current : rejection ? rejectionNotice.current : null;
    if (target?.getClientRects().length && document.activeElement === document.body) target.focus();
  }, [busy, rejection, uncertain, view]);

  const locations = allLocations.filter((location) => location.isSellable);
  const sessions = registers?.items.filter((item) => item.openSessionId) ?? [];
  const activeSession = sessionId ? sessions.find((item) => item.openSessionId === sessionId) : sessions[0];
  const activeLocation = locationId ? locations.find((item) => item.id === locationId) : locations[0];
  const setupReady = active && setup.cash.status === 'ready' && setup.locations.status === 'ready';
  // A cart brought back after a reload gets today's prices and stock before anything else.
  const restoring = useRef(Boolean(saved));
  useEffect(() => {
    if (!restoring.current || !setupReady || !activeLocation) return;
    restoring.current = false;
    revalidate(cart);
    // Runs once, when the till and the locations are ready.
  }, [setupReady, activeLocation]);
  // A cart that waited (after a reload or in another tab) gets today's prices and stock before charging.
  function revalidate(lines: CartLine[]) {
    if (!activeLocation || !lines.length) return;
    void Promise.all(lines.map((line) => Promise.all([
      api.resolvePrice(storeId, line.id).catch(() => null), sellableAt(line.id, activeLocation!.id),
    ]))).then((results) => {
      const short = lines.filter((line, index) => {
        const available = results[index][1];
        return available !== undefined && validQuantity(line.quantity) && Number(line.quantity) > available;
      }).map((line) => line.product + (line.size ? ' ' + line.size : ''));
      setCart((previous) => previous.map((line) => {
        const index = lines.findIndex((entry) => entry.id === line.id);
        if (index < 0) return line;
        const [quote, available] = results[index];
        const quantity = available !== undefined && available > 0 && validQuantity(line.quantity) && Number(line.quantity) > available ? String(available) : line.quantity;
        return { ...line, quantity, available, price: quote ? quote.amount : line.price };
      }));
      if (short.length) setError('Recuperamos tu carrito, pero cambió el stock de: ' + short.join(', ') + '. Revisalo antes de cobrar.');
    });
  }
  const canSell = Boolean(setupReady && activeSession?.openSessionId && activeLocation);
  const locked = busy || uncertain || collectionLocked || reservationLocked || returnLocked || !setupReady;
  const currency = registers?.currency ?? '';
  // Whole-cart percent: typed at the till, or the one set for the single payment method chosen.
  const manualValid = manualAdjustment !== null && validAdjustment(manualAdjustment.value);
  const manualPercent = manualValid ? (manualAdjustment!.mode === 'discount' ? -1 : 1) * Number(manualAdjustment!.value) : 0;
  // A wholesale sale (customer marked as wholesale, or the minimum of units) is paid in cash with its own discount;
  // the other methods keep the general percents, as the server checks.
  const cartUnits = cart.reduce((units, line) => units + (validQuantity(line.quantity) ? Number(line.quantity) : 0), 0);
  const wholesaleByUnits = wholesale.minUnits > 0 && cartUnits >= wholesale.minUnits;
  const wholesaleSale = wholesaleByUnits || (!reservation && Boolean(customer?.wholesale));
  const adjustments: Partial<PaymentAdjustments> = wholesaleSale && wholesale.cashPercent ? { ...methodAdjustments, cash: wholesale.cashPercent } : methodAdjustments;
  const offerMark = wholesaleByUnits && !reservation && customer !== null && !customer.wholesale;
  const creditHolder = reservation?.customerId ?? customer?.id ?? '';
  const editingCredit = editing?.credit?.customerId === creditHolder ? editing.credit.amount : '';
  useEffect(() => {
    setCredit(null);
    setUseCredit(false);
    if (!checkoutOpen || !creditHolder) return;
    let live = true;
    // Without an answer the balance is just not offered: the sale can still be charged.
    void api.customerCredit(storeId, creditHolder).then((found) => {
      if (!live) return;
      setCredit({ holder: creditHolder, balance: minorUnits(found.balance) + (editingCredit ? minorUnits(editingCredit) : 0n) });
      setUseCredit(Boolean(editingCredit));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [checkoutOpen, creditHolder, editingCredit, storeId, creditCheck]);
  const creditAvailable = credit?.holder === creditHolder ? credit.balance : 0n;
  const usingCredit = useCredit && creditAvailable > 0n;
  // Paying a part with credit is paying with several methods: the percent of a single method does not apply.
  const methodPercent = checkoutOpen && !usingCredit && (paymentMethods as readonly string[]).includes(method) ? adjustments[method as keyof PaymentAdjustments] ?? 0 : 0;
  const adjustmentPercent = manualAdjustment ? manualPercent : methodPercent;
  const adjustmentSource = manualAdjustment ? (manualPercent ? 'manual' as const : undefined) : methodPercent ? 'payment' as const : undefined;
  const adjustmentInvalid = manualAdjustment !== null && !manualValid ? 'Ingresá un porcentaje entero entre 1 y 50.'
    : manualPercent < 0 && !registers?.canDiscount ? 'Tu usuario no tiene permiso para aplicar descuentos.' : '';
  const totals = cartTotals(cart, adjustmentPercent);
  const total = totals.total;
  const listSubtotal = totals.list;
  const deposited = reservation?.deposit ? minorUnits(reservation.deposit.amount) : 0n;
  const beforeCredit = total - deposited;
  const creditUsed = usingCredit && beforeCredit > 0n ? (creditAvailable < beforeCredit ? creditAvailable : beforeCredit) : 0n;
  const due = beforeCredit - creditUsed;
  const prepaid = (deposited > 0n || creditUsed > 0n) && due === 0n;
  const onCredit = method === 'creditSale' && !prepaid;
  const splitPayments = method === 'mixed' || onCredit;
  // A credit sale rarely takes an advance: its five amount fields stay folded until asked for.
  const [advanceOpen, setAdvanceOpen] = useState(false);
  const advanceFolded = onCredit && !advanceOpen && !Object.values(allocations).some((value) => value?.trim()) && paymentIssue?.field !== 'allocations';
  const showTender = !prepaid && (method === 'cash' || (splitPayments && Boolean(allocations.cash?.trim())));
  const cartValid = cart.length > 0 && !adjustmentInvalid && cart.every((line) => line.price !== null && validQuantity(line.quantity) &&
    validDiscount(line.discountPercent) && (registers?.canDiscount || !Number(line.discountPercent)));

  function message(cause: unknown) {
    return cause instanceof Error ? cause.message : 'No pudimos completar la venta.';
  }

  function display(price: string) {
    return currencyLabel(currency) + ' ' + posPrice(price);
  }

  async function add(selected: Selected) {
    // Items can go in the cart with the till closed (to put them aside); charging needs it open.
    if (locked || !setupReady || !activeLocation) return;
    if (activeSession?.openSessionId) setSessionId(activeSession.openSessionId);
    setLocationId(activeLocation.id);
    setError('');
    setSale(null);
    const existing = cart.find((line) => line.id === selected.id);
    const itemName = selected.product + (selected.size ? ' ' + selected.size : '');
    if (existing) {
      if (existing.available !== undefined && Number(existing.quantity) >= existing.available) {
        setError(onlyLeft(itemName, existing.available));
        return;
      }
      notify('Sumaste otra ' + itemName);
      setCart((previous) => previous.map((line) => line.id === selected.id && Number(line.quantity) < 2147483647
        ? { ...line, quantity: String((validQuantity(line.quantity) ? Number(line.quantity) : 0) + 1) }
        : line));
      return;
    }
    if (cart.length >= 100) {
      setError('El carrito admite hasta 100 variantes.');
      return;
    }
    setBusy(true);
    try {
      const [quote, available] = await Promise.all([api.resolvePrice(storeId, selected.id), sellableAt(selected.id, activeLocation.id)]);
      if (available !== undefined && available <= 0) {
        setError('No hay stock de ' + itemName + ' para vender.');
        return;
      }
      setCart((previous) => [...previous, { ...selected, quantity: '1', price: quote.amount, available }]);
      if (quote.amount === null) setError(selected.product + ' no tiene precio en esta sucursal. Cargale precio en Productos.');
      else notify('Sumaste ' + selected.product + (selected.size ? ' ' + selected.size : ''));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  // Units of a variant that can be sold from this location; undefined when stock cannot be read (the server still checks).
  async function sellableAt(variantId: string, location: string) {
    try {
      const detail = await api.existence(storeId, variantId);
      const place = detail.locations.find((entry) => entry.id === location);
      const units = place ? place.sellable : detail.item.sellable;
      return Math.max(0, units ?? 0);
    } catch {
      return undefined;
    }
  }

  async function refreshPrices() {
    const prices = await Promise.all(cart.map((line) => api.resolvePrice(storeId, line.id)));
    setCart((previous) => previous.map((line) => {
      const index = cart.findIndex((original) => original.id === line.id);
      return index < 0 ? line : { ...line, price: prices[index].amount };
    }));
  }

  async function confirm(current: SaleAttempt) {
    if (confirming.current || attempt.current !== current) return;
    confirming.current = true;
    setBusy(true);
    onPending(true);
    setError('');
    setPaymentIssue(null);
    setRejection('');
    try {
      const confirmed = await api.confirmSale(current.input, current.key);
      attempt.current = null;
      if (current.input.replacesSaleId) { setEditing(null); notify('Corregiste la venta N.º ' + confirmed.number); }
      setUncertain(false);
      setCart([]);
      setReservation(null);
      setTender('');
      setAllocations({});
      setMethod('cash');
      setCustomer(null);
      setSellerId('');
      setChoosingCustomer(false);
      setManualAdjustment(null);
      setCheckoutOpen(false);
      setSale(confirmed);
      setAnnounceSale(true);
      onSold();
      onPending(false);
    } catch (cause) {
      const ambiguous = !(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500;
      setUncertain(ambiguous);
      if (ambiguous) {
        setError('No se pudo confirmar el resultado. Reintentá la misma venta para comprobar si se registró.');
      } else {
        attempt.current = null;
        onPending(false);
        const guidance = cause.code === 'sale_stock_insufficient'
          ? ' Revisá las cantidades o quitá la variante sin disponibilidad desde el carrito.'
          : cause.code === 'sale_location_unavailable' ? ' Elegí un depósito vendible para continuar.' : '';
        setRejection(message(cause) + guidance);
        if (cause.code === 'reservation_deposit_changed') onSold();
        if (cause.code === 'store_credit_insufficient') setCreditCheck((value) => value + 1);
        if (cause.code === 'sale_seller_required' || cause.code === 'sale_seller_unavailable') loadSellers.current();
        if (cause.code === 'sale_adjustment_changed' || cause.code === 'sale_wholesale_minimum') {
          void api.paymentAdjustments().then(setMethodAdjustments).catch(() => undefined);
          void api.wholesaleSettings().then(setWholesale).catch(() => undefined);
        }
        if (cause.code === 'sale_price_changed' || cause.code === 'sale_price_missing') {
          try { await refreshPrices(); } catch {
            setRejection('El precio cambió. Quitá las variantes y volvé a agregarlas para consultar los importes actuales.');
          }
        }
      }
    } finally {
      confirming.current = false;
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!checkoutOpen || locked || attempt.current || !activeSession?.openSessionId || !activeLocation || !cartValid || due < 0n) return;
    try {
      const input: SaleInput = {
        storeId, cashSessionId: activeSession.openSessionId, locationId: activeLocation.id, reservationId: reservation?.id,
        expectedDeposit: reservation?.deposit?.amount,
        items: cart.map((line) => ({ variantId: line.id, quantity: Number(line.quantity), expectedUnitPrice: line.price ?? '', discountPercent: Number(line.discountPercent || 0) || undefined })),
        ...(customer && !reservation ? { customerId: customer.id } : {}),
        ...(sellerId ? { sellerId } : {}),
        ...(adjustmentSource ? { adjustmentPercent, adjustmentSource } : {}),
        ...(offerMark && markWholesale ? { markWholesale: true } : {}),
        ...(editing ? { replacesSaleId: editing.saleId } : {}),
        ...withCredit(paymentInput()),
      };
      const next = { input, key: crypto.randomUUID() };
      // A correction replaces a sale already charged: ask first.
      if (editing) { setEditConfirm(next); return; }
      attempt.current = next;
      void confirm(next);
    } catch (cause) {
      const issue = cause instanceof PaymentIssue ? cause : new PaymentIssue(message(cause), 'method');
      setPaymentIssue(issue);
      const form = event.currentTarget;
      const target = issue.allocationMethod === 'cash' ? 'allocation-cash' : issue.allocationMethod ?? issue.field;
      requestAnimationFrame(() => form.parentElement?.querySelector<HTMLElement>('[data-payment-focus="' + target + '"]')?.focus());
    }
  }

  /** Adds the part paid with the balance in favour; the cash then goes as one more payment. */
  function withCredit(input: SalePaymentInput): SalePaymentInput {
    if (creditUsed === 0n) return input;
    const used = { method: 'store_credit' as const, amount: decimalText(creditUsed) };
    if ('cashReceived' in input) return { payments: [{ method: 'cash', amount: decimalText(due), cashReceived: input.cashReceived }, used] };
    return { ...input, payments: [...input.payments, used] };
  }

  function paymentInput(): SalePaymentInput {
    if (due < 0n) throw new PaymentIssue('La seña supera el total vigente de la venta.', 'method');
    if (prepaid) return { payments: [] };
    if (method === 'cash') return { cashReceived: readCash(tender, due, 'El efectivo recibido no cubre el total.').amount };
    if (due === 0n) throw new PaymentIssue('Registrá la venta de importe cero con la opción Efectivo.', 'method');
    if (method !== 'mixed' && method !== 'creditSale') return { payments: [{ method, amount: decimalText(due) }] };

    const { payments, paid } = paymentAllocations();
    if (!onCredit && payments.length < 2) throw new PaymentIssue('Ingresá importes para al menos dos medios de pago.', 'allocations');
    if (onCredit && !customer) throw new PaymentIssue('Elegí un cliente para la venta fiada.', 'customer');
    if (onCredit && paid >= due) throw new PaymentIssue('La venta fiada debe dejar un saldo pendiente.', 'allocations');
    if (!onCredit && paid !== due) {
      throw new PaymentIssue('La suma de los pagos debe coincidir con el total de la venta.', 'allocations');
    }
    const applied = payments.map((payment) => {
      if (payment.method !== 'cash') return payment;
      const cashReceived = readCash(tender, minorUnits(payment.amount), 'El efectivo recibido no cubre la parte en efectivo.').amount;
      return { ...payment, cashReceived };
    });
    if (onCredit && customer) return { payments: applied, onCredit: true as const };
    return { payments: applied };
  }

  function paymentAllocations() {
    const payments = paymentMethods.flatMap((entry) => {
      const raw = allocations[entry]?.trim();
      if (!raw) return [];
      try {
        const amount = decimalInput(raw);
        return minorUnits(amount) === 0n ? [] : [{ method: entry, amount }];
      } catch (cause) {
        throw new PaymentIssue(paymentLabels[entry] + '. ' + message(cause), 'allocations', undefined, entry);
      }
    });
    return { payments, paid: payments.reduce((sum, payment) => sum + minorUnits(payment.amount), 0n) };
  }

  function allocationOverview() {
    if (!splitPayments || !cartValid || due < 0n || prepaid) return null;
    try {
      return paymentAllocations();
    } catch {
      return null;
    }
  }

  async function loadReservation(item: Reservation) {
    if (locked) return;
    if ((cart.length || reservation) && others.length + 1 >= maxCarts) {
      setError('Hay ' + maxCarts + ' carritos abiertos. Cobrá o vaciá alguno para entregar la reserva.');
      return;
    }
    if (!activeSession?.openSessionId || !locations.some((location) => location.id === item.locationId)) {
      setError('Necesitás una caja abierta y la ubicación vendible de la reserva.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const prices = await Promise.all(item.items.map((line) => api.resolvePrice(storeId, line.variantId)));
      // The cart in progress waits in its tab while the reservation is delivered.
      if (cart.length || reservation) showTab(null, others);
      setCheckoutOpen(false);
      setReservation(item);
      setLocationId(item.locationId);
      setSessionId(activeSession.openSessionId);
      setMethod('cash');
      setTender('');
      setAllocations({});
      setCustomer(null);
      setSale(null);
      setCart(item.items.map((line, index) => ({
        ...line, id: line.variantId, quantity: String(line.quantity), price: prices[index].amount,
      })));
      showTransaction(false);
      if (prices.some((price) => price.amount === null)) setError('La reserva incluye una variante sin precio para esta sucursal.');
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function startEdit(detail: Sale) {
    if (locked) return;
    const open = others.find((tab) => tab.editing?.saleId === detail.id);
    if (open) {
      showTab(open, others);
      window.location.hash = routeHref('vender');
      return;
    }
    if ((cart.length || reservation) && editing?.saleId !== detail.id && others.length + 1 >= maxCarts) {
      setError('Hay ' + maxCarts + ' carritos abiertos. Cobrá o vaciá alguno para corregir la venta.');
      window.location.hash = routeHref('vender');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const prices = await Promise.all(detail.items.map((line) => api.resolvePrice(storeId, line.variantId)));
      // The sale in progress waits in its tab while the correction is made.
      if ((cart.length || reservation) && editing?.saleId !== detail.id) showTab(null, others);
      setReservation(null);
      setSale(null);
      setCheckoutOpen(false);
      setCart(detail.items.map((line, index) => ({
        id: line.variantId, sku: line.sku, product: line.product, size: line.size, color: line.color,
        quantity: String(line.quantity), price: prices[index].amount, discountPercent: line.discountPercent ? String(line.discountPercent) : undefined,
      })));
      setCustomer(detail.customer ? { id: detail.customer.id, name: detail.customer.name, document: detail.customer.document ?? '', phone: '', email: '', address: '' } : null);
      setSellerId(detail.seller?.id ?? '');
      setManualAdjustment(detail.adjustmentSource === 'manual' && detail.adjustmentPercent
        ? { mode: detail.adjustmentPercent < 0 ? 'discount' : 'surcharge', value: String(Math.abs(detail.adjustmentPercent)) } : null);
      const paid = detail.payments.filter((payment) => payment.method !== 'store_credit');
      const usedCredit = detail.payments.find((payment) => payment.method === 'store_credit')?.amount;
      setTender('');
      if (detail.credit) {
        setMethod('creditSale');
        setAllocations(Object.fromEntries(paid.map((payment) => [payment.method, payment.amount])));
      } else if (paid.length > 1) {
        setMethod('mixed');
        setAllocations(Object.fromEntries(paid.map((payment) => [payment.method, payment.amount])));
      } else {
        setMethod((paid[0]?.method as SalePaymentMethod | undefined) ?? 'cash');
        setAllocations({});
      }
      setEditing({ saleId: detail.id, number: detail.number, ...(usedCredit && detail.customer ? { credit: { customerId: detail.customer.id, amount: usedCredit } } : {}) });
      window.location.hash = routeHref('vender');
      showTransaction(false);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function openTicket(id: string, opener: HTMLButtonElement) {
    if (ticketBusy || !active) return;
    const generation = ++ticketGeneration.current;
    ticketOpener.current = opener;
    setAnnounceSale(false);
    setTicketBusy(true);
    setTicketError('');
    try {
      const [data, { TicketDialog }] = await Promise.all([api.saleTicket(storeId, id), import('./TicketDialog')]);
      if (generation === ticketGeneration.current) setTicket({ data, Dialog: TicketDialog });
    } catch (cause) {
      if (generation === ticketGeneration.current) setTicketError(message(cause));
    } finally {
      if (generation === ticketGeneration.current) setTicketBusy(false);
    }
  }

  function closeTicket() {
    ticketGeneration.current++;
    const opener = ticketOpener.current;
    ticketOpener.current = null;
    setTicket(null);
    requestAnimationFrame(() => {
      if (opener?.isConnected && opener.getClientRects().length) opener.focus();
    });
  }

  const paymentVisible = checkoutOpen && cart.length > 0;

  // The browser's (or the mouse's) Back button walks back the steps of Vender instead of leaving it: payment → cart,
  // and on a narrow screen cart → products. Each step is one history entry on the same address.
  const step = !active ? 0 : paymentVisible ? 2 : !wide && compactPane === 'transaction' ? 1 : 0;
  const pushedSteps = useRef(0);
  const ignoredPops = useRef(0);
  useEffect(() => {
    if (!active) { pushedSteps.current = 0; return; }
    if (step > pushedSteps.current) {
      for (let next = pushedSteps.current + 1; next <= step; next++) window.history.pushState({ posStep: next }, '');
      pushedSteps.current = step;
    } else if (step < pushedSteps.current && (window.history.state as { posStep?: number } | null)?.posStep === pushedSteps.current) {
      // Left a step with a button on screen: drop the entries it had, so Back does not replay it.
      ignoredPops.current += 1;
      window.history.go(step - pushedSteps.current);
      pushedSteps.current = step;
    } else if (step < pushedSteps.current) pushedSteps.current = step;
  }, [step, active]);
  useEffect(() => {
    if (!active) return;
    const onPop = (event: PopStateEvent) => {
      if (ignoredPops.current > 0) { ignoredPops.current -= 1; return; }
      const target = (event.state as { posStep?: number } | null)?.posStep ?? 0;
      if (target >= pushedSteps.current) { pushedSteps.current = target; return; }
      pushedSteps.current = target;
      if (target < 2 && checkoutOpen) setCheckoutOpen(false);
      if (target < 1 && !wide) showCatalog();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  });
  const sellerMissing = sellers.length > 0 && !sellerId;
  const canOpenCheckout = canSell && cartValid && due >= 0n;
  const canCheckout = canOpenCheckout && !sellerMissing;

  function selectPayment(next: CheckoutMethod) {
    setMethod(next);
    setAdvanceOpen(false);
    setPaymentIssue(null);
    setRejection('');
    setTender('');
    setAllocations({});
    if (reservation) setCustomer({ id: reservation.customerId, name: reservation.customerName, phone: '', email: '', address: '', document: '' });
  }

  function cashOverview(cashAssigned?: string) {
    if (!showTender || !tender.trim() || !cartValid || due < 0n) return null;
    if (method !== 'cash' && cashAssigned === undefined) return null;
    try {
      const cashAmount = cashAssigned === undefined ? due : minorUnits(cashAssigned);
      return readCash(tender, cashAmount, method === 'cash'
        ? 'El efectivo recibido no cubre el total.'
        : 'El efectivo recibido no cubre la parte en efectivo.');
    } catch (cause) {
      return cause instanceof PaymentIssue ? cause : null;
    }
  }

  function changeQuantity(id: string, delta: number) {
    const current = cart.find((line) => line.id === id);
    if (current && delta > 0 && current.available !== undefined && Number(current.quantity) + delta > current.available) {
      setError(onlyLeft(current.product + (current.size ? ' ' + current.size : ''), current.available));
      return;
    }
    setCart((previous) => previous.map((line) => {
      if (line.id !== id || !validQuantity(line.quantity)) return line;
      const next = Number(line.quantity) + delta;
      if (delta > 0 && line.available !== undefined && next > line.available) return line;
      return next >= 1 && next <= 2147483647 ? { ...line, quantity: String(next) } : line;
    }));
  }

  function showTransaction(payment: boolean) {
    if (compactPane === 'products' && window.matchMedia('(max-width: 1000px)').matches) {
      catalogScroll.current = window.scrollY;
    }
    setCompactPane('transaction');
    requestAnimationFrame(() => {
      const heading = payment ? checkoutHeading.current : cartHeading.current;
      if (payment && uncertain && retryButton.current?.getClientRects().length) retryButton.current.focus();
      else heading?.focus();
    });
  }

  function showCatalog(focusSearch = false) {
    setCompactPane('products');
    if (focusSearch) setSearchFocus(value => value + 1);
    requestAnimationFrame(() => {
      if (window.matchMedia('(max-width: 1000px)').matches && !focusSearch) window.scrollTo(0, catalogScroll.current);
    });
  }

  function openCheckout() {
    setPaymentIssue(null);
    setRejection('');
    setCheckoutOpen(true);
    showTransaction(true);
  }

  function currentTab(): CartTab | null {
    return cart.length || reservation ? { id: tabId, n: tabNumber, cart, customer, manualAdjustment, editing, sellerId, reservation } : null;
  }

  /** Puts the cart in front of the seller; the one being served waits in its tab (an empty one is dropped). */
  function showTab(next: CartTab | null, waiting: CartTab[]) {
    const kept = currentTab();
    const rest = waiting.filter((tab) => tab.id !== next?.id);
    const list = kept ? [...rest, kept] : rest;
    setOthers(list);
    setTabId(next?.id ?? crypto.randomUUID());
    setTabNumber(next?.n ?? freeNumber(list));
    setCart(next?.cart ?? []);
    setCustomer(next?.customer ?? null);
    setManualAdjustment(next?.manualAdjustment ?? null);
    setEditing(next?.editing ?? null);
    setSellerId(next?.sellerId ?? '');
    setReservation(next?.reservation ?? null);
    if (next?.reservation) setLocationId(next.reservation.locationId);
    setCheckoutOpen(false); setTender(''); setAllocations({}); setMethod('cash'); setChoosingCustomer(false);
    setOtherOpen(false); setAdjustOpen(false); setDiscountOpen(false); setDiscountLine(''); setConfirmClear(false);
    setReserving(false); setReserveError(''); setError(''); setSale(null); setPaymentIssue(null); setRejection('');
    if (next?.cart.length) revalidate(next.cart);
    return list;
  }

  function newTab() {
    if (others.length + 1 >= maxCarts) { setError('Podés tener hasta ' + maxCarts + ' carritos abiertos. Cobrá o vaciá alguno.'); return; }
    showTab(null, others);
    showCatalog(true);
  }

  function clearCart() {
    setCart([]);
    setEditing(null);
    setDiscountOpen(false);
    setCheckoutOpen(false);
    setTender('');
    setAllocations({});
    setMethod('cash');
    setCustomer(null);
    setSellerId('');
    setManualAdjustment(null);
    setOtherOpen(false);
    setAdjustOpen(false);
    setError('');
    setConfirmClear(false);
    setReserving(false);
    showCatalog(true);
  }

  async function openTill() {
    const register = registers?.items.find(item => item.id === tillRegister && !item.openSessionId)
      ?? registers?.items.find(item => !item.openSessionId);
    if (!register || tillBusy) return;
    let opening: string;
    try {
      // The drawer keeps what was left at the last close: money only leaves through «Sacar plata».
      opening = register.carriedCash ?? decimalInput(tillCash.trim() || '0');
    } catch (cause) {
      setTillError(message(cause));
      return;
    }
    setTillBusy(true);
    setTillError('');
    try {
      const session = await api.openCash(storeId, register.id, opening, tillKey.current);
      tillKey.current = crypto.randomUUID();
      setSessionId(session.id);
      setTillCash('');
      setSetupAttempt(value => value + 1);
      setSearchFocus(value => value + 1);
    } catch (cause) {
      setTillError(cause instanceof ApiError && cause.status === 403 ? 'Tu usuario no puede abrir la caja. Pedíselo a quien administra.' : message(cause));
    } finally {
      setTillBusy(false);
    }
  }

  async function reserveCart() {
    if (!customer || !activeLocation || reserveBusy || !cart.length) return;
    const due = reserveUntil ? new Date(reserveUntil.length === 10 ? reserveUntil + 'T23:59' : reserveUntil) : null;
    if (due && due.getTime() <= Date.now()) {
      setReserveError('Elegí una fecha que todavía no haya pasado.');
      return;
    }
    setReserveBusy(true);
    setReserveError('');
    onPending(true);
    try {
      const created = await api.createReservation({
        storeId, locationId: activeLocation.id, customerId: customer.id, expiresAt: due?.toISOString(),
        items: cart.map(line => ({ variantId: line.id, quantity: Number(line.quantity) })),
      }, reserveKey.current);
      reserveKey.current = crypto.randomUUID();
      const name = customer.name;
      clearCart();
      setReserveUntil('');
      setDepositFor(created.id);
      setReservationsOpen(true);
      notify('Reservado para ' + name + '. Si deja seña, cobrala en Reservas.');
      onSold();
    } catch (cause) {
      const ambiguous = !(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500;
      setReserveError(ambiguous ? 'No sabemos si se guardó. Tocá «Reservar» otra vez: no se duplica.' : message(cause));
      if (!ambiguous) reserveKey.current = crypto.randomUUID();
    } finally {
      setReserveBusy(false);
      onPending(false);
    }
  }

  const cartTotalLabel = !cart.length ? display('0.00') : cartValid ? display(decimalText(total)) : 'Total pendiente';
  useEffect(() => {
    onCartChanged(storeId, { units: cartUnits, total: cartTotalLabel });
  }, [onCartChanged, storeId, cartUnits, cartTotalLabel]);
  const paymentErrorId = instanceId + '-payment-error';
  const adjustmentAbs = totals.adjustment < 0n ? -totals.adjustment : totals.adjustment;
  const methodName = (entry: CheckoutMethod) => entry === 'mixed' ? 'Varios medios' : entry === 'creditSale' ? 'Fiado' : paymentLabels[entry];
  const allocation = checkoutOpen ? allocationOverview() : null;
  const difference = allocation ? due - allocation.paid : null;
  const cash = paymentVisible ? cashOverview(allocation?.payments.find((payment) => payment.method === 'cash')?.amount) : null;
  const cashIssue = paymentIssue?.field === 'cash' ? paymentIssue : cash instanceof PaymentIssue ? cash : null;
  const cashTarget = method === 'cash' ? due : allocation?.payments.find(payment => payment.method === 'cash') ? minorUnits(allocation.payments.find(payment => payment.method === 'cash')!.amount) : null;
  const bills = cashTarget && cashTarget > 0n ? quickBills(cashTarget) : [];
  const checkoutBlocked = !canSell ? (sessions.length ? 'Elegí dónde sale la mercadería.' : 'Abrí la caja para cobrar.')
    : cart.some((line) => line.price === null) ? 'Hay un producto sin precio. Quitalo o cargale precio en Productos.'
    : !cartValid ? 'Revisá las cantidades marcadas en rojo.'
    : due < 0n ? 'La seña es mayor que el total.' : '';
  const confirmBlocked = checkoutBlocked || (sellerMissing ? 'Tocá el nombre de quien vendió.' : '');
  const checkoutBlockId = instanceId + '-checkout-blocked';
  const sessionErrorId = sessionId && !activeSession ? instanceId + '-session-error' : undefined;
  const locationErrorId = locationId && !activeLocation ? instanceId + '-location-error' : undefined;
  const freeRegisters = registers?.items.filter(item => !item.openSessionId) ?? [];
  const tillCarried = (freeRegisters.find(item => item.id === tillRegister) ?? freeRegisters[0])?.carriedCash;
  const discountChips = [5, 10, 15, 20];
  // «Otro» stays open once chosen, even when the number typed matches a chip (5, 10…) or it is a surcharge.
  const otherAdjustment = Boolean(manualAdjustment) && (otherOpen || manualAdjustment!.mode === 'surcharge' || !discountChips.map(String).includes(manualAdjustment!.value));
  const amountDue = cartValid && due >= 0n ? display(decimalText(due)) : '';
  if (active && [setup.cash, setup.locations].some(read => read.status === 'denied' || read.status === 'session')) {
    return <div role="alert" className="pos-operation-error"><p>{[setup.cash,setup.locations].find(read => read.status === 'session' || read.status === 'denied')?.message}</p>
      <button type="button" className="pos-secondary" onClick={() => setSetupAttempt(value => value + 1)}>Verificar acceso</button></div>;
  }
  const lines = <ul className="sale-lines" aria-label="Productos del carrito">{cart.map((line) => {
    const invalidQuantity = !validQuantity(line.quantity);
    const unauthorizedDiscount = !registers?.canDiscount && Boolean(Number(line.discountPercent));
    const discountError = unauthorizedDiscount ? 'Tu usuario no puede hacer descuentos.'
      : !validDiscount(line.discountPercent) ? 'Poné un número entero entre 0 y 80.' : '';
    const lineErrorId = instanceId + '-line-' + line.id;
    const editingDiscount = !paymentVisible && (discountLine === line.id || Boolean(discountError));
    const frozen = paymentVisible;
    return <li key={line.id} className="sale-line" data-invalid={invalidQuantity || Boolean(discountError) || line.price === null || undefined}>
      <div className="sale-line-head">
        <div>
          <strong>{line.product}</strong>
          <small>{[line.color, line.size && 'talle ' + line.size].filter(Boolean).join(' · ') || line.sku}
            {line.price === null ? <b className="sale-warn"> · Sin precio</b> : ' · ' + display(line.price) + ' c/u'}
            {Number(line.discountPercent) > 0 && validDiscount(line.discountPercent) && <b className="sale-off"> · −{line.discountPercent} %</b>}</small>
        </div>
        {!frozen && <button type="button" className="sale-x" disabled={locked} aria-label={'Quitar ' + line.product + ' ' + (line.size ?? line.sku)}
          onClick={() => setCart((previous) => previous.filter((item) => item.id !== line.id))}>×</button>}
      </div>
      <div className="sale-line-foot">
        {frozen ? <span className="sale-qty-text">{line.quantity} {line.quantity === '1' ? 'unidad' : 'unidades'}</span>
          : <div className="sale-stepper" role="group" aria-label={'Cantidad de ' + line.product}>
          <button type="button" aria-label="Una menos" disabled={locked || invalidQuantity || Number(line.quantity) <= 1}
            onClick={() => changeQuantity(line.id, -1)}>−</button>
          <input type="number" aria-label={'Cantidad de ' + line.product} inputMode="numeric" value={line.quantity} min={1} max={line.available ?? 2147483647} step={1}
            required disabled={locked} aria-invalid={invalidQuantity} aria-describedby={invalidQuantity ? lineErrorId + '-quantity' : undefined}
            onChange={(event) => {
              const typed = event.target.value;
              const capped = line.available !== undefined && validQuantity(typed) && Number(typed) > line.available;
              if (capped) setError(onlyLeft(line.product + (line.size ? ' ' + line.size : ''), line.available!));
              setCart((previous) => previous.map((item) => item.id === line.id ? { ...item, quantity: capped ? String(line.available) : typed } : item));
            }} />
          <button type="button" aria-label="Una más" title={line.available !== undefined && Number(line.quantity) >= line.available ? 'No hay más stock' : undefined}
            disabled={locked || invalidQuantity || Number(line.quantity) >= Math.min(2147483647, line.available ?? 2147483647)}
            onClick={() => changeQuantity(line.id, 1)}>+</button>
        </div>}
        {!frozen && registers?.canDiscount && line.price !== null && <button type="button" className="sale-link-small" aria-expanded={editingDiscount}
          disabled={locked} onClick={() => setDiscountLine(current => current === line.id ? '' : line.id)}>Descontar</button>}
        <strong className="sale-line-total">{line.price !== null && !invalidQuantity && validDiscount(line.discountPercent) ? display(decimalText(lineTotal(line))) : '—'}</strong>
      </div>
      {editingDiscount && <label className="sale-line-discount">Descuento a esta prenda
        <span><input name={'discount-' + line.id} type="number" inputMode="numeric" min={0} autoFocus max={registers?.canDiscount ? 80 : 0} step={1}
          value={line.discountPercent ?? ''} placeholder="0" disabled={locked || line.price === null}
          aria-invalid={Boolean(discountError)} aria-describedby={discountError ? lineErrorId + '-discount' : undefined}
          onChange={(event) => {
            const discountPercent = event.target.value;
            setCart((previous) => previous.map((item) => item.id === line.id ? { ...item, discountPercent } : item));
            setAllocations({}); setTender('');
          }}
          onKeyDown={(event) => { if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); if (!discountError) setDiscountLine(''); } }} />%</span>
      </label>}
      {invalidQuantity && <p id={lineErrorId + '-quantity'} className="sale-note-error">Poné una cantidad entera, de 1 para arriba.</p>}
      {discountError && <p id={lineErrorId + '-discount'} className="sale-note-error">{discountError}</p>}
    </li>;
  })}</ul>;
  const customerRow = reservation
    ? <div className="sale-customer"><span>Cliente: <strong>{reservation.customerName}</strong></span><small>De la reserva</small></div>
    : customer && !choosingCustomer
      ? <div className="sale-customer"><span>Cliente: <strong>{customer.name}</strong> <WholesaleTag customer={customer} />{customer.document && <small> · DNI {customer.document}</small>}</span>
        <span className="sale-customer-actions">
          <button type="button" className="sale-link" disabled={locked} onClick={() => setChoosingCustomer(true)}>Cambiar</button>
          <button type="button" className="sale-link" disabled={locked || onCredit && paymentVisible} onClick={() => setCustomer(null)}>Quitar</button>
        </span></div>
      : choosingCustomer || (onCredit && paymentVisible) || reserving
        ? <div className="sale-customer-picker" tabIndex={-1} data-payment-focus="customer">
          <div className="sale-customer-picker-head"><strong>{onCredit && paymentVisible ? '¿A quién le fiás?' : reserving ? '¿Para quién es la reserva?' : '¿Quién compra?'}</strong>
            {choosingCustomer && <button type="button" className="sale-link" onClick={() => setChoosingCustomer(false)}>Cancelar</button>}</div>
          <CustomerPicker storeId={storeId} disabled={locked} selection={null} label="Nombre, DNI o teléfono" onSelect={(selected) => {
            setCustomer(selected); setChoosingCustomer(false); setPaymentIssue(null); setReserveError(''); setMarkWholesale(true);
            // Wholesale customers pay in cash.
            if (selected?.wholesale && method !== 'cash' && method !== 'creditSale' && checkoutOpen) selectPayment('cash');
          }} />
        </div>
        : <div className="sale-customer"><span>Cliente: <strong>Consumidor final</strong></span>
          <button type="button" className="sale-link" disabled={locked} onClick={() => setChoosingCustomer(true)}>Elegir</button></div>;
  const totalsBlock = <dl className="sale-totals">
    {cartValid && listSubtotal !== total && <div><dt>Subtotal</dt><dd>{display(decimalText(listSubtotal))}</dd></div>}
    {cartValid && totals.list > totals.subtotal && <div className="off"><dt>Descuento en prendas</dt><dd>− {display(decimalText(totals.list - totals.subtotal))}</dd></div>}
    {cartValid && totals.adjustment !== 0n && <div className={totals.adjustment < 0n ? 'off' : 'up'}>
      <dt>{totals.adjustment < 0n ? 'Descuento' : 'Recargo'} {Math.abs(adjustmentPercent)} %{adjustmentSource === 'payment' ? (wholesaleSale && method === 'cash' && wholesale.cashPercent ? ' mayorista en efectivo' : ' por ' + methodName(method).toLowerCase()) : ''}</dt>
      <dd>{totals.adjustment < 0n ? '− ' : '+ '}{display(decimalText(adjustmentAbs))}</dd></div>}
    {reservation?.deposit && <div className="off"><dt>Seña que ya dejó</dt><dd>− {display(reservation.deposit.amount)}</dd></div>}
    {creditUsed > 0n && <div className="off"><dt>Saldo a favor</dt><dd>− {display(decimalText(creditUsed))}</dd></div>}
    <div className="sale-total"><dt>{paymentVisible || reservation?.deposit ? 'A cobrar' : 'Total'}</dt>
      <dd>{cartValid && due >= 0n ? display(decimalText(due)) : '—'}</dd></div>
  </dl>;
  // On a wide screen the payment steps take the big column, like the approved design; the cart stays on the right.
  const payMoved = paymentVisible && wide && paySlot !== null;
  const movePay = (node: ReactNode) => payMoved ? createPortal(node, paySlot!) : node;
  return (
    <>
      {active && (setup.cash.status === 'loading' || setup.locations.status === 'loading') && !registers && <p role="status" className="sale-loading">Preparando la caja…</p>}
      {active && (['cash','locations'] as const).map(resource => setup[resource].status === 'error' && <p className="sale-banner" role="alert" key={resource}>{setup[resource].message} <button type="button" className="sale-link" onClick={() => setSetupAttempt(value => value + 1)}>Probar de nuevo</button></p>)}

      <section className="sale-view" hidden={view !== 'checkout'} aria-labelledby={instanceId + "-pos-title"}>
        <h2 id={instanceId + "-pos-title"} className="pos-sr-only">Vender</h2>
        <p className="pos-sr-only" role="status">{sale && announceSale && `Venta N.º ${sale.number} registrada por ${display(sale.total)}.`}</p>
        <HeadSlot id="workspace-head-status" show={active && view === 'checkout'}><div className="sale-place">
            {activeSession ? <span className="sale-status">Caja abierta</span> : setup.cash.status === 'ready' && <span className="sale-status off">Caja cerrada</span>}
            {stores.length > 1 && <label><span className="pos-sr-only">Sucursal</span>
              <select name="posStore" value={storeId} disabled={locked || cart.length > 0} onChange={(event) => onStore(event.target.value)}>
                {stores.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select></label>}
            {sessions.length > 1 && <label><span className="pos-sr-only">Caja</span>
              <select name="posSession" aria-invalid={Boolean(sessionErrorId)} value={activeSession?.openSessionId ?? ''} disabled={locked}
                onChange={(event) => setSessionId(event.target.value)}>
                {!activeSession && <option value="">Elegí la caja</option>}
                {sessions.map((item) => <option key={item.id} value={item.openSessionId ?? ''}>{item.name}</option>)}
              </select></label>}
            {locations.length > 1 && <label><span className="pos-sr-only">Sale de</span>
              <select name="posLocation" aria-invalid={Boolean(locationErrorId)} value={activeLocation?.id ?? ''} disabled={locked || Boolean(reservation)}
                onChange={(event) => setLocationId(event.target.value)}>
                {!activeLocation && <option value="">Elegí de dónde sale</option>}
                {locations.map((item) => <option key={item.id} value={item.id}>Sale de {item.name}</option>)}
              </select></label>}
          </div></HeadSlot>
        <HeadSlot id="workspace-head-actions" show={active && view === 'checkout'}><div className="sale-top-actions">
            <a className="sale-ghost" href="#/ventas/historial">Cambio o devolución</a>
            {registers && <button type="button" className="sale-ghost" aria-expanded={reservationsOpen}
              onClick={() => { setReservationsOpen(value => !value); setDepositFor(''); }}>Reservas{activeReservations ? ' (' + activeReservations + ')' : ''}</button>}
          </div></HeadSlot>
        {sessionErrorId && <p role="alert" className="sale-banner">La caja elegida se cerró. Elegí otra para seguir.</p>}
        {locationErrorId && <p role="alert" className="sale-banner">El lugar de donde salía la mercadería ya no está disponible. Elegí otro.</p>}
        {setup.locations.status === 'ready' && !locations.length && <p role="status" className="sale-banner">Esta sucursal no tiene un lugar desde donde vender. Configuralo en Productos › Stock.</p>}
        {error && !uncertain && !paymentVisible && <p role="alert" className="sale-banner">{error}</p>}
        {toast && <p role="status" className="sale-toast" key={toastKey}>{toast}</p>}
        {registers && reservationsOpen && <div className="sale-reservations">
          <Reservations storeId={storeId} locations={locations} registers={registers} revision={historyRevision} depositFor={depositFor}
            disabled={busy || uncertain || collectionLocked || returnLocked || Boolean(reservation)} onPending={(pending) => { setReservationLocked(pending); onPending(pending); }}
            onChanged={onSold} onClose={() => { setReservationsOpen(false); setDepositFor(''); }}
            onCheckout={(item) => { setReservationsOpen(false); void loadReservation(item); }} />
        </div>}
        {setup.cash.status === 'ready' && registers && !sessions.length && <div className="sale-closed">
          <h3>La caja está cerrada</h3>
          {registers.items.length === 0 ? <p>Todavía no hay ninguna caja creada. <a href="#/finanzas/caja">Crear la caja</a></p> : <>
            <p>{tillCarried != null ? 'Abrila para cobrar.' : 'Contá la plata que hay en el cajón y abrila para cobrar.'} Mientras tanto podés armar el carrito y reservar prendas.</p>
            <div className="sale-closed-form">
              {freeRegisters.length > 1 && <label>Caja
                <select value={tillRegister || freeRegisters[0]?.id} onChange={event => setTillRegister(event.target.value)}>
                  {freeRegisters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select></label>}
              {tillCarried != null ? <p className="sale-till-carried">Arranca con <strong>{display(tillCarried)}</strong>
                <small>Es lo que quedó en el cajón al cerrar la caja anterior.</small></p>
              : <label>Plata en el cajón
                <input inputMode="decimal" placeholder="0" value={tillCash} maxLength={19} onChange={event => { setTillCash(event.target.value); setTillError(''); }}
                  onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void openTill(); } }} /></label>}
              <button type="button" className="sale-primary" disabled={tillBusy || !freeRegisters.length} onClick={() => void openTill()}>
                {tillBusy ? 'Abriendo…' : 'Abrir caja y seguir'}</button>
            </div>
            {!freeRegisters.length && <p>Todas las cajas están en uso.</p>}
            {tillError && <p role="alert" className="sale-note-error">{tillError}</p>}
          </>}
        </div>}
        {(others.length > 0 || ((cart.length > 0 || reservation) && setupReady)) && <div className="sale-carts" role="tablist" aria-label="Carritos abiertos">
          {[...others.map((tab) => ({ tab, current: false })), { tab: { id: tabId, n: tabNumber, cart, customer, manualAdjustment, editing, sellerId, reservation }, current: true }]
            .sort((a, b) => a.tab.n - b.tab.n).map(({ tab, current }) => {
              const units = tabUnits(tab.cart);
              const name = tab.reservation ? 'Reserva de ' + tab.reservation.customerName : tab.editing ? 'Corrección N.º ' + tab.editing.number
                : tab.customer?.name ?? 'Carrito ' + tab.n;
              return <button key={tab.id} type="button" role="tab" aria-selected={current} className="sale-tab" disabled={!current && (locked || paymentVisible)}
                title={!current && paymentVisible ? 'Terminá o volvé del cobro para cambiar de carrito' : undefined}
                onClick={() => { if (!current) { showTab(tab, others); showTransaction(false); } }}>
                <span>{name}</span><small>{units ? units + (units === 1 ? ' prenda' : ' prendas') : current && sale ? 'Cobrado' : 'Vacío'}</small>
              </button>;
            })}
          <button type="button" className="sale-tab sale-tab-new" disabled={locked || paymentVisible || (!cart.length && !reservation)}
            title={!cart.length && !reservation ? 'Este carrito está vacío: usalo para el nuevo cliente' : undefined}
            onClick={newTab}>+ Otro cliente</button>
        </div>}
        {(setupReady && activeLocation || cart.length > 0 || reservation || sale) && <div className="sale-layout" data-pane={compactPane} data-paying={paymentVisible || undefined}>
          <div className="sale-products">
            <div ref={setPaySlot} className="sale-pay-slot" />
            {setupReady && activeLocation && <SaleProductPicker key={pickerKey} storeId={storeId} disabled={locked || paymentVisible} focusRequest={searchFocus} onSelect={(selected) => {
              if (!cart.length) setCheckoutOpen(false);
              return add(selected);
            }} />}
            {reservation && <div className="sale-reservation-note"><strong>Estás entregando la reserva de {reservation.customerName}.</strong>
              <p>Si se lleva otra cosa, quitá o sumá prendas: la seña{reservation.deposit ? ' de ' + display(reservation.deposit.amount) : ''} se descuenta igual. También podés hacer descuentos o recargos.</p></div>}
          </div>
          <aside className="sale-cart" aria-labelledby={instanceId + '-cart-title'}>
            {sale && !cart.length ? <div className="sale-done">
              <span className="sale-done-check" aria-hidden="true">✓</span>
              <h3 ref={resultHeading} tabIndex={-1} id={instanceId + '-cart-title'}>¡Listo! Venta N.º {sale.number}</h3>
              {minorUnits(sale.change || '0') > 0n ? <p className="sale-change-big">Vuelto <strong>{display(sale.change)}</strong></p>
                : <p className="sale-done-total">Cobraste <strong>{display(sale.total)}</strong></p>}
              <dl className="sale-done-detail"><SalePaymentBreakdown sale={sale} display={display} /></dl>
              <button type="button" className="sale-primary" onClick={() => { setSale(null); setPickerKey(value => value + 1); showCatalog(true); }}>Nueva venta</button>
              <button type="button" className="sale-secondary" disabled={ticketBusy} onClick={(event) => void openTicket(sale.id, event.currentTarget)}>
                {ticketBusy ? 'Preparando…' : 'Imprimir ticket'}</button>
            </div> : <>
            {paymentVisible && movePay(<div className="sale-cart-head sale-pay-head">
              <h3 ref={checkoutHeading} tabIndex={-1} id={payMoved ? undefined : instanceId + '-cart-title'}>Cobrar{reservation ? ' la reserva' : ''}</h3>
              <button type="button" className="sale-link" disabled={locked} onClick={() => { setCheckoutOpen(false); showTransaction(false); }}>‹ Volver al carrito</button>
            </div>)}
            {(!paymentVisible || payMoved) && <div className="sale-cart-head">
              <h3 ref={paymentVisible ? undefined : cartHeading} tabIndex={-1} id={instanceId + '-cart-title'}>Carrito{cartUnits ? ' · ' + cartUnits + (cartUnits === 1 ? ' prenda' : ' prendas') : ''}</h3>
              <span className="sale-cart-head-actions">
              {!paymentVisible && <button type="button" className="sale-link sale-only-phone" onClick={() => showCatalog()}>‹ Productos</button>}
              {/* Start over from the top of the cart, where it is seen even on a short screen. */}
              {!paymentVisible && !reservation && cart.length > 0 && (confirmClear
                ? <span className="sale-confirm-clear">¿Vaciar? <button type="button" className="sale-link danger" onClick={clearCart}>Sí, vaciar</button>
                  <button type="button" className="sale-link" onClick={() => setConfirmClear(false)}>No</button></span>
                : <button type="button" className="sale-link danger" disabled={locked} onClick={() => setConfirmClear(true)}>Vaciar carrito</button>)}
              </span>
            </div>}
            {editing && <div className="sale-editing" role="status">
              <span>Estás corrigiendo la <strong>venta N.º {editing.number}</strong>. Cambiá lo que haga falta y cobrá: se reemplaza con el mismo número.</span>
              <button type="button" className="sale-link danger" disabled={locked} onClick={clearCart}>Cancelar corrección</button>
            </div>}
            <ConfirmDialog open={!!editConfirm} title={'¿Estás seguro de corregir la venta N.º ' + (editing?.number ?? '') + '?'} confirmLabel="Sí, guardar la corrección"
              onCancel={() => setEditConfirm(null)} onConfirm={() => { const next = editConfirm; setEditConfirm(null); if (!next) return; attempt.current = next; void confirm(next); }}>
              <p>La venta queda como está ahora en el carrito, con el mismo número y la misma hora. El stock, la caja, los reportes y las comisiones se ajustan solos.
                Queda registrado cómo era antes y quién la corrigió.</p>
            </ConfirmDialog>
            {!cart.length ? <div className="sale-empty">
              {/* Swapping the reserved garment empties the cart for a moment: the reservation is still being delivered. */}
              {reservation ? <div className="sale-reservation-waiting" role="status">
                <p><strong>Seguís entregando la reserva de {reservation.customerName}.</strong>
                  {' '}Elegí la prenda que se lleva{reservation.deposit ? ': la seña de ' + display(reservation.deposit.amount) + ' se descuenta igual' : ''}.</p>
                <p className="sale-reservation-hint">La reserva no se canceló.</p>
                <button type="button" className="sale-link" disabled={locked} onClick={() => {
                  setReservation(null); setCart([]); setMethod('cash'); setCustomer(null); setTender(''); setAllocations({}); setError('');
                }}>Dejar la reserva para otro momento</button>
              </div> : <p>Tocá una prenda para sumarla<br />o pasá el código por el lector.</p>}
            </div> : <div className="sale-form" role="group" aria-label="Venta en curso"
              onKeyDown={(event) => { if (paymentVisible && event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault(); }}>
              {reservation && !paymentVisible && <div className="sale-reservation-bar"><span>Reserva de <strong>{reservation.customerName}</strong></span>
                <button type="button" className="sale-link" disabled={locked} onClick={() => {
                  setReservation(null); setCart([]); setMethod('cash'); setCustomer(null); setTender(''); setAllocations({}); setError('');
                }}>Sacar del carrito</button></div>}
              {paymentVisible && !payMoved ? <details className="sale-summary"><summary>{cartUnits} {cartUnits === 1 ? 'prenda' : 'prendas'} · ver detalle</summary>{lines}</details> : lines}
              <div className="sale-meta">
              {customerRow}
              {wholesaleSale && cart.length > 0 && <div className="sale-wholesale">
                <p><b>Venta mayorista</b>{wholesale.cashPercent ? ' · ' + Math.abs(wholesale.cashPercent) + ' % de descuento en efectivo' : ''}
                  {wholesaleByUnits && !customer?.wholesale && <small> Lleva {wholesale.minUnits} prendas o más.</small>}</p>
                {offerMark && <label><input type="checkbox" checked={markWholesale} disabled={locked} onChange={(event) => setMarkWholesale(event.target.checked)} />
                  Dejar a {customer!.name} como cliente mayorista</label>}
              </div>}
              {paymentIssue?.field === 'customer' && <p id={paymentErrorId} role="alert" className="sale-note-error">{paymentIssue.message}</p>}
              {!paymentVisible && registers?.canDiscount && !discountOpen && !manualAdjustment && <button type="button" className="sale-link sale-discount-open"
                disabled={locked} onClick={() => setDiscountOpen(true)}>Hacer un descuento</button>}
              {!paymentVisible && registers?.canDiscount && (discountOpen || manualAdjustment) && <div className="sale-discounts" role="group" aria-label="Descuento a toda la venta">
                <span>Descuento</span>
                {discountChips.map(percent => {
                  const on = !otherAdjustment && manualAdjustment?.mode === 'discount' && manualAdjustment.value === String(percent);
                  return <button key={percent} type="button" aria-pressed={on} disabled={locked}
                    onClick={() => { setOtherOpen(false); setManualAdjustment(on ? null : { mode: 'discount', value: String(percent) }); setAllocations({}); setTender(''); }}>{percent} %</button>;
                })}
                <button type="button" aria-pressed={otherAdjustment} disabled={locked}
                  onClick={() => { setOtherOpen(!otherAdjustment); setManualAdjustment(otherAdjustment ? null : { mode: 'discount', value: '' }); setAllocations({}); setTender(''); }}>Otro</button>
              </div>}
              {!paymentVisible && manualAdjustment && otherAdjustment && <div className="sale-adjust-other">
                <div role="group" aria-label="Tipo de ajuste" className="sale-segment">
                  <button type="button" aria-pressed={manualAdjustment.mode === 'discount'} disabled={locked || !registers?.canDiscount}
                    onClick={() => setManualAdjustment({ ...manualAdjustment, mode: 'discount' })}>Descuento</button>
                  <button type="button" aria-pressed={manualAdjustment.mode === 'surcharge'} disabled={locked}
                    onClick={() => setManualAdjustment({ ...manualAdjustment, mode: 'surcharge' })}>Recargo</button>
                </div>
                <label><span className="pos-sr-only">Porcentaje</span>
                  <input name="adjustmentPercent" inputMode="numeric" maxLength={2} value={manualAdjustment.value} placeholder="%" autoFocus disabled={locked}
                    aria-invalid={Boolean(adjustmentInvalid)} onChange={(event) => { setManualAdjustment({ ...manualAdjustment, value: event.target.value.replace(/\D/g, '') }); setAllocations({}); }} /> %</label>
              </div>}
              {adjustmentInvalid && <p className="sale-note-error" role="alert">{adjustmentInvalid}</p>}
              </div>
              {totalsBlock}
              {paymentVisible && movePay(<>
              {<div className="sale-pay">
                {sellers.length > 0 && <SellerPicker sellers={sellers} value={sellerId} disabled={locked} missing={sellerMissing}
                  noteId={checkoutBlockId} onChange={(id) => { setSellerId(id); setRejection(''); }} />}
                {creditAvailable > 0n && beforeCredit > 0n && <label className="sale-credit"><input type="checkbox" checked={useCredit} disabled={locked}
                  onChange={(event) => { setUseCredit(event.target.checked); setAllocations({}); setTender(''); setPaymentIssue(null); }} />
                  <span><b>Usar su saldo a favor</b><small>{creditUsed > 0n ? 'Usa ' + display(decimalText(creditUsed)) + (creditAvailable > creditUsed ? ' y le quedan ' + display(decimalText(creditAvailable - creditUsed)) : ' y no le queda saldo')
                    : 'Tiene ' + display(decimalText(creditAvailable))}{usingCredit && !manualAdjustment && (paymentMethods as readonly string[]).includes(method) && adjustments[method as keyof PaymentAdjustments]
                    ? ' · Sin el ajuste por medio de pago' : ''}</small></span></label>}
                {prepaid ? <p className="sale-paid-note">{creditUsed > 0n ? 'El saldo a favor cubre lo que falta. Solo queda confirmar.' : 'La seña cubre todo. Solo falta confirmar la entrega.'}</p> : <>
                  <fieldset className="sale-methods" tabIndex={-1} data-payment-focus="method" aria-describedby={paymentIssue?.field === 'method' ? paymentErrorId : undefined}>
                    <legend>¿Cómo paga?</legend>
                    {([...paymentMethods, 'creditSale', 'mixed'] as const).map((entry) => {
                      const percent = !usingCredit && (paymentMethods as readonly string[]).includes(entry) ? adjustments[entry as keyof PaymentAdjustments] ?? 0 : 0;
                      return <button key={entry} type="button" className={entry === 'mixed' ? 'sale-method minor' : 'sale-method'} aria-pressed={method === entry} disabled={locked}
                        onClick={() => { if (method !== entry) selectPayment(entry); }}>
                        {methodName(entry)}{percent !== 0 && <small data-tone={percent < 0 ? 'off' : 'up'}>{percentText(percent)}</small>}
                      </button>;
                    })}
                  </fieldset>
                  {paymentIssue?.field === 'method' && <p id={paymentErrorId} role="alert" className="sale-note-error">{paymentIssue.message}</p>}
                  {advanceFolded && <button type="button" className="sale-link" disabled={locked} onClick={() => setAdvanceOpen(true)}>+ Deja algo a cuenta (opcional)</button>}
                  {splitPayments && !advanceFolded && <fieldset className="sale-split" tabIndex={-1} data-payment-focus="allocations"
                    aria-describedby={paymentIssue?.field === 'allocations' ? paymentErrorId : undefined}>
                    <legend>{onCredit ? 'Lo que deja a cuenta (opcional)' : '¿Cuánto con cada medio?'}</legend>
                    {paymentMethods.map((entry) => <label key={entry}>{paymentLabels[entry]}
                      <input inputMode="decimal" maxLength={19} disabled={locked} value={allocations[entry] ?? ''} placeholder="0"
                        data-payment-focus={entry === 'cash' ? 'allocation-cash' : entry} aria-invalid={paymentIssue?.allocationMethod === entry}
                        onChange={(event) => { setAllocations((previous) => ({ ...previous, [entry]: event.target.value })); setPaymentIssue(null); }} />
                    </label>)}
                    {allocation && difference !== null && <p className="sale-split-balance">
                      {difference < 0n ? 'Te pasaste ' : onCredit ? 'Queda debiendo ' : difference === 0n ? 'Cubierto ✓ ' : 'Falta asignar '}
                      {difference !== 0n && <strong>{display(decimalText(difference < 0n ? -difference : difference))}</strong>}</p>}
                    {paymentIssue?.field === 'allocations' && <p id={paymentErrorId} role="alert" className="sale-note-error">{paymentIssue.message}</p>}
                  </fieldset>}
                  {showTender && <div className="sale-cash">
                    <label>¿Con cuánto paga?
                      <input name="cashReceived" inputMode="decimal" value={tender} maxLength={19} disabled={locked} data-payment-focus="cash" placeholder="0"
                        aria-invalid={Boolean(cashIssue)} aria-describedby={cashIssue ? instanceId + '-cash-error' : undefined}
                        onChange={(event) => { setTender(event.target.value); setPaymentIssue(null); }} />
                    </label>
                    {bills.length > 0 && <div className="sale-bills" role="group" aria-label="Billetes">
                      {bills.map(bill => <button key={bill.toString()} type="button" disabled={locked} aria-pressed={Boolean(tender) && (() => { try { return minorUnits(decimalInput(tender)) === bill; } catch { return false; } })()}
                        onClick={() => { setTender(decimalText(bill).replace('.', ',')); setPaymentIssue(null); }}>{bill === cashTarget ? 'Justo' : wholeMoney(bill)}</button>)}
                    </div>}
                    {cash && !(cash instanceof PaymentIssue) && <p className="sale-change">Vuelto <strong>{display(decimalText(cash.difference))}</strong></p>}
                    {cashIssue && <p id={instanceId + '-cash-error'} role="alert" className="sale-note-error">
                      {cashIssue.message}{cashIssue.missing !== undefined && ' Faltan ' + display(decimalText(cashIssue.missing)) + '.'}</p>}
                  </div>}
                </>}
                {/* Also when the credit covers it all: a discount leaves more balance to the customer. */}
                {(!prepaid || creditUsed > 0n) && <details className="sale-more-options" open={adjustOpen || manualAdjustment !== null && !manualValid}
                    onToggle={(event) => setAdjustOpen(event.currentTarget.open)}>
                    <summary>Descuento o recargo a mano</summary>
                    <div className="sale-adjust-other">
                      <div role="group" aria-label="Tipo de ajuste" className="sale-segment">
                        <button type="button" aria-pressed={manualAdjustment?.mode === 'discount'} disabled={locked || !registers?.canDiscount}
                          onClick={() => setManualAdjustment({ mode: 'discount', value: manualAdjustment?.value ?? '' })}>Descuento</button>
                        <button type="button" aria-pressed={manualAdjustment?.mode === 'surcharge'} disabled={locked}
                          onClick={() => setManualAdjustment({ mode: 'surcharge', value: manualAdjustment?.value ?? '' })}>Recargo</button>
                        {manualAdjustment && <button type="button" disabled={locked} onClick={() => setManualAdjustment(null)}>{methodPercent ? 'Usar el del medio' : 'Sin ajuste'}</button>}
                      </div>
                      {manualAdjustment && <label><span className="pos-sr-only">Porcentaje</span>
                        <input inputMode="numeric" maxLength={2} value={manualAdjustment.value} placeholder="%" disabled={locked} aria-invalid={Boolean(adjustmentInvalid)}
                          onChange={(event) => { setManualAdjustment({ ...manualAdjustment, value: event.target.value.replace(/\D/g, '') }); setAllocations({}); }} /> %</label>}
                    </div>
                  </details>}
              </div>}
              {error && !uncertain && <p role="alert" className="sale-note-error">{error}</p>}
              {rejection && <p ref={rejectionNotice} tabIndex={-1} role="alert" className="sale-rejection"><strong>No se pudo cobrar.</strong> {rejection}</p>}
              </>)}
            </div>}
            {/* The charge button submits this form; the customer search keeps its own form, so they are not nested. */}
            <form id={instanceId + "-pos-checkout"} aria-label="Cobrar venta" hidden onSubmit={submit} />
            {cart.length > 0 && movePay(<div className="sale-cart-foot">
              {(paymentVisible ? confirmBlocked : checkoutBlocked) && <p id={checkoutBlockId} className="sale-block-note" role="status">{paymentVisible ? confirmBlocked : checkoutBlocked}</p>}
              <div role="status" className="pos-sr-only">{busy && confirming.current ? 'Cobrando…' : ''}</div>
              {!paymentVisible && <button type="button" className="sale-primary sale-charge" disabled={locked || !canOpenCheckout}
                aria-describedby={checkoutBlocked ? checkoutBlockId : undefined} onClick={openCheckout}>Cobrar {amountDue}</button>}
              {paymentVisible && !uncertain && <button type="submit" className="sale-primary sale-charge" form={instanceId + "-pos-checkout"} disabled={locked || !canCheckout}
                aria-describedby={confirmBlocked ? checkoutBlockId : undefined}>
                {busy && confirming.current ? 'Cobrando…' : onCredit ? 'Anotar el fiado de ' + amountDue : prepaid ? (reservation ? 'Entregar la reserva' : 'Cobrar con el saldo a favor') : 'Cobrar ' + amountDue}</button>}
              {uncertain && <div className="sale-retry">
                {error && <p role="alert"><strong>No sabemos si se cobró.</strong> Se cortó la conexión. Tocá el botón: si ya se había registrado, no se cobra dos veces.</p>}
                <button ref={retryButton} type="button" className="sale-primary" disabled={busy} onClick={() => { if (attempt.current) void confirm(attempt.current); }}>Comprobar y terminar el cobro</button>
              </div>}
              {!paymentVisible && !reservation && <div className="sale-cart-actions">
                {!reserving ? <button type="button" className="sale-link" disabled={locked || !cartValid} onClick={() => { setReserving(true); setReserveError(''); }}>Reservar con seña</button>
                  : <span />}
              </div>}
              {reserving && !paymentVisible && <div className="sale-reserve">
                <strong>Reservar estas prendas</strong>
                <p>Quedan guardadas a nombre del cliente y no se pueden vender a otro. La seña se cobra en el paso siguiente.</p>
                {!customer && <p className="sale-note-error">Elegí el cliente arriba.</p>}
                <label>Hasta cuándo (opcional)<input type="datetime-local" value={reserveUntil} onChange={event => setReserveUntil(event.target.value)} /></label>
                {reserveError && <p role="alert" className="sale-note-error">{reserveError}</p>}
                <div className="sale-reserve-actions">
                  <button type="button" className="sale-primary" disabled={!customer || reserveBusy || locked} onClick={() => void reserveCart()}>{reserveBusy ? 'Reservando…' : 'Reservar'}</button>
                  <button type="button" className="sale-link" disabled={reserveBusy} onClick={() => { setReserving(false); setReserveError(''); }}>Cancelar</button>
                </div>
              </div>}
            </div>)}
            </>}
          </aside>
          {(cart.length > 0 || uncertain || reservation) && <div className="sale-cart-bar">
            <button type="button" onClick={() => showTransaction(paymentVisible)} disabled={!cart.length && !uncertain && !reservation}>
              <span>{uncertain ? 'Terminar el cobro' : cart.length ? 'Ver carrito · ' + cartUnits + (cartUnits === 1 ? ' prenda' : ' prendas')
                : reservation ? 'Reserva de ' + reservation.customerName + ' · elegí la prenda' : 'Carrito vacío'}</span>
              <strong>{cartTotalLabel}</strong>
            </button>
          </div>}
        </div>}
      </section>
      <section hidden={view !== 'history'} aria-label="Historial de ventas">
        {!registers && setup.cash.status === 'loading' && <p role="status">Cargando historial…</p>}
        {registers && <div className="vh-tabs" role="tablist" aria-label="Ventas y reservas">
          <button type="button" role="tab" aria-selected={historyTab === 'sales'} onClick={() => setHistoryTab('sales')}>Ventas</button>
          <button type="button" role="tab" aria-selected={historyTab === 'reservations'} onClick={() => setHistoryTab('reservations')}>
            Reservas{activeReservations ? ' (' + activeReservations + ')' : ''}</button>
        </div>}
        {registers && historyTab === 'reservations' && <div role="tabpanel" className="sale-reservations vh-reservations">
          <Reservations storeId={storeId} locations={locations} registers={registers} revision={historyRevision}
            disabled={busy || uncertain || collectionLocked || returnLocked || Boolean(reservation)} onPending={(pending) => { setReservationLocked(pending); onPending(pending, 'ventas'); }}
            onChanged={onSold}
            onCheckout={(item) => { window.location.hash = routeHref('vender'); void loadReservation(item); }} />
        </div>}
        {registers && historyTab === 'sales' && <SalesHistory active={active && view === 'history'} storeId={storeId} timezone={registers.timezone} revision={historyRevision}
          ticketBusy={ticketBusy} locations={allLocations} registers={registers} disabled={busy || uncertain || collectionLocked || reservationLocked} linked={linkedSale}
          onReturnPending={(pending) => { setReturnLocked(pending); returnLockedRef.current = pending; onPending(pending, 'ventas'); }}
          onReturned={onSold} onTicket={(id, opener) => void openTicket(id, opener)} onEdit={(detail) => void startEdit(detail)} />}
      </section>
      <section hidden={view !== 'customers'} aria-label="Clientes y fiados">
        {!registers && setup.cash.status === 'loading' && <p role="status">Cargando clientes…</p>}
        {registers && <Receivables active={active && view === 'customers'} showAccounts={customerAccounts} key={storeId} storeId={storeId} revision={historyRevision} ticketBusy={ticketBusy} registers={registers}
          disabled={busy || uncertain || reservationLocked || returnLocked} onPending={(pending) => { setCollectionLocked(pending); onPending(pending, 'clientes'); }}
          onCollected={onSold} onTicket={(id, opener) => void openTicket(id, opener)} />}
      </section>
      {ticketError && <p role="alert">{ticketError}</p>}
      {ticket && <ticket.Dialog key={ticket.data.sale.id} ticket={ticket.data} onClose={closeTicket} />}
    </>
  );
}


function useWide() {
  const query = '(min-width: 1001px)';
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setWide(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return wide;
}
