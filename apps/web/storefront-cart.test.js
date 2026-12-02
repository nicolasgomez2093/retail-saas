import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const file = await readFile(new URL('./src/storefront/cart.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(file, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const cart = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const line = (variantId, price, quantity = 1, extra = {}) => ({
  variantId, productId: 'p-' + variantId, name: 'Remera Lino Hombre', size: 'M', color: 'Blanco', price, imageId: 'img', quantity, ...extra,
});

test('suma en centavos sin errores de punto flotante', () => {
  const lines = [line('a', '0.10', 3), line('b', '0.20'), line('c', '25000.00', 2)];
  assert.equal(cart.total(lines), 5000050n);
  assert.equal(cart.money(cart.total(lines)), '$ 50.000,50');
  assert.equal(cart.money(2500000n), '$ 25.000');
  assert.equal(cart.money(1234567n, 'USD'), 'USD 12.345,67');
  assert.throws(() => cart.cents('1e3'));
});

test('agregar la misma variante suma cantidades con tope', () => {
  let lines = cart.addLine([], line('a', '100', 2));
  lines = cart.addLine(lines, line('a', '120', 3));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].quantity, 5);
  assert.equal(lines[0].price, '120', 'toma el precio más reciente');
  lines = cart.addLine(lines, line('a', '120', 50));
  assert.equal(lines[0].quantity, cart.maxQuantity);
  lines = cart.addLine(lines, line('b', '50'));
  assert.equal(cart.units(lines), cart.maxQuantity + 1);
  assert.deepEqual(cart.setQuantity(lines, 'a', 0).map((item) => item.variantId), ['b']);
  assert.equal(cart.setQuantity(lines, 'b', 4).find((item) => item.variantId === 'b').quantity, 4);
});

test('descarta carritos guardados inválidos', () => {
  assert.deepEqual(cart.parseCart('no es json'), []);
  assert.deepEqual(cart.parseCart('{"a":1}'), []);
  const stored = JSON.stringify([line('a', '100'), { ...line('b', '1,5') }, { ...line('c', '10'), quantity: 0 }, { variantId: 'd' }]);
  assert.deepEqual(cart.parseCart(stored).map((item) => item.variantId), ['a']);
});

test('arma el mensaje de WhatsApp con talle, color, cantidades y total', () => {
  const text = cart.orderMessage({
    store: 'La E', currency: 'ARS', customer: '  Juan  ', note: '', link: 'https://retail.example/tienda/lae',
    lines: [line('a', '25000.00', 2), line('b', '18000.00', 1, { name: 'Gorra Trucker', size: 'U', color: 'Negro' })],
  });
  assert.equal(text, [
    '¡Hola La E! Quiero hacer este pedido:',
    '',
    '1. Remera Lino Hombre — Talle M · Blanco',
    '   2 × $ 25.000 = $ 50.000',
    '2. Gorra Trucker — Talle U · Negro',
    '   1 × $ 18.000 = $ 18.000',
    '',
    '*Total: $ 68.000*',
    'Nombre: Juan',
    '',
    'Pedido armado en https://retail.example/tienda/lae',
  ].join('\n'));
  const url = cart.whatsappURL('+54 9 11 5555-6666', text);
  assert.ok(url.startsWith('https://wa.me/5491155556666?text='));
  assert.equal(decodeURIComponent(url.split('?text=')[1]), text);
});

test('una variante sin talle ni color no agrega detalle', () => {
  assert.equal(cart.variantLabel({ size: '', color: '' }), '');
  assert.equal(cart.variantLabel({ size: '40', color: '' }), 'Talle 40');
});

test('ordena talles conocidos y respeta el orden del catálogo si hay talles desconocidos', () => {
  assert.deepEqual(cart.sortSizes(['M', 'L', 'S', 'XL']), ['S', 'M', 'L', 'XL']);
  assert.deepEqual(cart.sortSizes(['42', '38', '40', '36']), ['36', '38', '40', '42']);
  assert.deepEqual(cart.sortSizes(['Único']), ['Único']);
  assert.deepEqual(cart.sortSizes(['Bebé', 'S', 'M']), ['Bebé', 'S', 'M']);
});

test('muestra de color: gana la del catálogo, si no hay usa nombres comunes', () => {
  assert.equal(cart.swatchColor('Negro', '#000000'), '#000000');
  assert.equal(cart.swatchColor('Azul marino', null), '#1f2f52');
  assert.equal(cart.swatchColor('Marrón oscuro', null), '#6b4528');
  assert.equal(cart.swatchColor('Estampado', null), null);
});

test('texto sobre el color del comercio: blanco en colores oscuros, oscuro en claros', () => {
  assert.equal(cart.accentInk('#1f5c48'), '#fff');
  assert.equal(cart.accentInk('#c0392b'), '#fff');
  assert.equal(cart.accentInk('#f2cf4a'), '#1c2321');
  assert.equal(cart.accentInk('#ffffff'), '#1c2321');
  assert.equal(cart.accentInk('rojo'), '#fff');
});

test('no deja pedir más unidades que las que el local puede vender', () => {
  // Three units in stock: adding 2 and then 5 stops at 3.
  let lines = cart.addLine([], line('a', '100.00', 2, { max: 3 }));
  lines = cart.addLine(lines, line('a', '100.00', 5, { max: 3 }));
  assert.equal(lines[0].quantity, 3);
  assert.equal(cart.room(lines, 'a', 3), 0);
  assert.equal(cart.room(lines, 'b', 3), 3);
  // The stepper of the cart cannot go above the limit either.
  assert.equal(cart.setQuantity(lines, 'a', 9)[0].quantity, 3);
  // A variant with nothing to sell is never added.
  assert.deepEqual(cart.addLine([], line('z', '100.00', 1, { max: 0 })), []);
  // Old carts (no limit stored) keep the general cap of 20.
  assert.equal(cart.setQuantity([line('b', '1.00', 1)], 'b', 50)[0].quantity, 20);
  // When the store has fewer units now, the cart comes down to them; unchanged limits keep the same array.
  const updated = cart.applyLimits([line('a', '100.00', 5, { max: 20 }), line('b', '1.00', 2, { max: 4 })], { a: 2, b: 4 });
  assert.deepEqual(updated.map((item) => [item.quantity, item.max]), [[2, 2], [2, 4]]);
  const same = [line('b', '1.00', 2, { max: 4 })];
  assert.equal(cart.applyLimits(same, { b: 4 }), same);
  // Stored carts with a broken limit are discarded.
  assert.deepEqual(cart.parseCart(JSON.stringify([line('a', '1.00', 1, { max: 'x' })])), []);
  assert.equal(cart.parseCart(JSON.stringify([line('a', '1.00', 1, { max: 2 })])).length, 1);
});
