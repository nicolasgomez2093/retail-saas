import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

async function load(path, replace = {}) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  let { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
  for (const [from, to] of Object.entries(replace)) outputText = outputText.replaceAll(`'${from}'`, `'${to}'`);
  return 'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64');
}
const payment = await import(await load('./src/features/suppliers/supplierPayment.ts', {
  '../../shared/lib/decimal': await load('./src/shared/lib/decimal.ts'),
}));
const orders = [{ id: 'a', balance: '400.00' }, { id: 'b', balance: '350.00' }, { id: 'c', balance: '250.00' }];

test('reparte de la compra más vieja a la más nueva, primero el descuento', () => {
  const { covered, leftover } = payment.spread(orders, 5000n, 80000n);
  assert.deepEqual(covered.get('a'), { discount: 5000n, paid: 35000n, left: 0n });
  assert.deepEqual(covered.get('b'), { discount: 0n, paid: 35000n, left: 0n });
  assert.deepEqual(covered.get('c'), { discount: 0n, paid: 10000n, left: 15000n });
  assert.equal(leftover, 0n);
});

test('lo que excede queda como resto a favor', () => {
  assert.equal(payment.spread(orders, 0n, 105000n).leftover, 5000n);
  assert.equal(payment.spread([], 0n, 3000n).leftover, 3000n);
});

test('calcula porcentajes, cheques iguales y vencimientos', () => {
  assert.equal(payment.percentOf('7,5', 100001n), 7500n);
  assert.equal(payment.percentOf('101', 100n), null);
  assert.equal(payment.percentOf('-5', 100n), null);
  assert.deepEqual(payment.splitEvenly(100000n, 3), [33300n, 33300n, 33400n]);
  assert.equal(payment.addDays('2026-12-26', 30), '2027-01-25');
});

test('no elige solo lo que falta recibir ni lo que no tiene total', () => {
  assert.equal(payment.chosenByDefault({ balance: '1.00', status: 'RECEIVED' }), true);
  assert.equal(payment.chosenByDefault({ balance: '1.00', status: 'OPEN' }), false);
  assert.equal(payment.chosenByDefault({ balance: null, status: 'RECEIVED' }), false);
});
