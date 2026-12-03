import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const file = await readFile(new URL('./src/features/pos/cartMath.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(file, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const math = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const lines = [{ price: '10000.55', quantity: '2', discountPercent: '10' }, { price: '333.33', quantity: '3' }];

test('el descuento general se calcula igual que en el servidor', () => {
  // Same cases as the API test: line −10 % rounds down, cart −5 % rounds half up per unit.
  assert.equal(math.cartTotals(lines, -5).total, 1805094n);
  const plain = [{ price: '10000.55', quantity: '2' }, { price: '333.33', quantity: '3' }];
  assert.equal(math.cartTotals(plain, 15).total, 2415125n);
  assert.equal(math.cartTotals(plain, -10).total, 1890100n);
  assert.equal(math.cartTotals(plain, 2).total, 2142112n);
  const totals = math.cartTotals(lines, -5);
  assert.equal(totals.list, 2100109n);
  assert.equal(totals.subtotal, 1900099n);
  assert.equal(totals.adjustment, totals.total - totals.subtotal);
});

test('valida porcentajes', () => {
  assert.equal(math.validAdjustment('10'), true);
  assert.equal(math.validAdjustment('0'), false);
  assert.equal(math.validAdjustment('51'), false);
  assert.equal(math.validAdjustment('5.5'), false);
});

test('el ticket reconstruye el subtotal antes del descuento general', () => {
  const sale = { adjustmentPercent: -5, items: [
    { unitPrice: '8550.48', quantity: 2, discountPercent: 10, listUnitPrice: '10000.55' },
    { unitPrice: '316.66', quantity: 3, discountPercent: 0, listUnitPrice: '333.33' }] };
  const before = math.beforeAdjustment(sale);
  assert.deepEqual(before.units, [900050n, 33333n]);
  assert.equal(before.subtotal, 1900099n);
});
