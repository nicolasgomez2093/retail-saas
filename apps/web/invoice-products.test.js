import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('./src/features/purchases/invoiceProducts.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const products = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const line = (key, name, size = '', color = '', code = '') => ({ key, name, size, color, code });

test('agrupa los renglones de un mismo artículo sin importar mayúsculas ni espacios', () => {
  const groups = products.groupNewProducts([line(0, 'Remera lisa', 'M'), line(1, ' remera  LISA ', 'L'), line(2, 'Jean mom'), line(3, '  ')]);
  assert.deepEqual(groups.map((group) => [group.name, group.lines.map((item) => item.key)]), [['Remera lisa', [0, 1]], ['Jean mom', [2]]]);
});

test('arma talle y color solo si la factura los muestra, y une combinaciones repetidas', () => {
  const [group] = products.groupNewProducts([line(0, 'Remera', 'M', 'Negro', '7790001112223'), line(1, 'Remera', 'L', ''),
    line(2, 'Remera', 'm', 'negro', '7790001112223'), line(3, 'Remera', 'L', '', 'ABC-12')]);
  const { attributes, variants, indexOf } = products.quickVariantsFor(group, '25000.00');
  assert.deepEqual(attributes, [{ name: 'Talle', role: 'size' }, { name: 'Color', role: 'color' }]);
  assert.deepEqual(variants.map((item) => item.values), [['M', 'Negro'], ['L', 'Sin color']]);
  assert.deepEqual(variants.map((item) => item.barcode), [{ mode: 'existing', code: '7790001112223' }, { mode: 'internal', code: '' }]);
  assert.ok(variants.every((item) => item.quantity === 0 && item.price === '25000.00' && item.sku === ''));
  assert.deepEqual([0, 1, 2, 3].map((key) => indexOf.get(key)), [0, 1, 0, 1]);
});

test('un artículo sin talle ni color es un producto simple de una sola variante', () => {
  const [group] = products.groupNewProducts([line(0, 'Cinturón cuero'), line(1, 'cinturón cuero')]);
  const { attributes, variants, indexOf } = products.quickVariantsFor(group, null);
  assert.deepEqual(attributes, []);
  assert.equal(variants.length, 1);
  assert.deepEqual(variants[0].values, []);
  assert.equal(variants[0].price, null);
  assert.deepEqual([indexOf.get(0), indexOf.get(1)], [0, 0]);
});
