import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('./src/features/reports/sellerPeriods.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { periodContaining, stepPeriod, periodTitle, periodHint } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

test('semanas de lunes a domingo, con flechas', () => {
  // Thursday 10/12/2026.
  const week = periodContaining('week', '2026-12-10');
  assert.deepEqual(week, { fromDate: '2026-12-07', toDate: '2026-12-13' });
  // A Sunday belongs to the week that started on Monday.
  assert.deepEqual(periodContaining('week', '2026-12-13'), week);
  assert.deepEqual(stepPeriod('week', week, -1), { fromDate: '2026-11-30', toDate: '2026-12-06' });
  assert.deepEqual(stepPeriod('week', week, 1), { fromDate: '2026-12-14', toDate: '2026-12-20' });
  assert.equal(periodTitle('week', week), 'Semana del 7 al 13 de diciembre');
  assert.equal(periodTitle('week', stepPeriod('week', week, -1)), 'Semana del 30 de noviembre al 6 de diciembre');
  assert.equal(periodHint('week', week, '2026-12-10'), 'Esta semana');
  assert.equal(periodHint('week', stepPeriod('week', week, -1), '2026-12-10'), 'La semana pasada');
});

test('quincenas y meses, con febrero y cambio de año', () => {
  const first = periodContaining('fortnight', '2026-12-10');
  assert.deepEqual(first, { fromDate: '2026-12-01', toDate: '2026-12-15' });
  assert.deepEqual(stepPeriod('fortnight', first, 1), { fromDate: '2026-12-16', toDate: '2026-12-31' });
  assert.deepEqual(stepPeriod('fortnight', first, -1), { fromDate: '2026-11-16', toDate: '2026-11-30' });
  assert.deepEqual(periodContaining('fortnight', '2027-02-20'), { fromDate: '2027-02-16', toDate: '2027-02-28' });
  assert.deepEqual(periodContaining('month', '2028-02-10'), { fromDate: '2028-02-01', toDate: '2028-02-29' });
  assert.deepEqual(stepPeriod('month', periodContaining('month', '2027-01-05'), -1), { fromDate: '2026-12-01', toDate: '2026-12-31' });
  assert.equal(periodTitle('fortnight', first), '1.ª quincena de diciembre 2026');
  assert.equal(periodTitle('month', first), 'Diciembre 2026');
  assert.equal(periodTitle('custom', { fromDate: '2026-12-02', toDate: '2026-12-09' }), 'Del 2 al 9 de diciembre');
  assert.equal(periodTitle('custom', { fromDate: '2026-12-28', toDate: '2027-01-03' }), 'Del 28 de diciembre de 2026 al 3 de enero');
  assert.equal(periodHint('month', periodContaining('month', '2026-11-03'), '2026-12-10'), 'El mes pasado');
});
