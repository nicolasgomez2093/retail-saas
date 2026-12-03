import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const file = await readFile(new URL('./src/shared/scanner.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(file, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const scanner = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

test('limpia los símbolos que algunos lectores agregan antes o después del código', () => {
  assert.equal(scanner.cleanScan(')2420550000000078'), '2420550000000078');
  assert.equal(scanner.cleanScan(' ]C17791234567890) '), 'C17791234567890');
  assert.equal(scanner.cleanScan('REM-LIN-M'), 'REM-LIN-M');
});

test('reconoce una lectura por la velocidad de las teclas', () => {
  const fast = Array.from({ length: 13 }, (_, i) => i * 8);
  const person = Array.from({ length: 13 }, (_, i) => i * 140);
  assert.equal(scanner.isScanBurst(fast), true);
  assert.equal(scanner.isScanBurst(person), false);
  assert.equal(scanner.isScanBurst([0, 5, 10]), false);
});
