import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { atImportStage, ImportFailure, importFailureMessage, importMessages, knownImportFailures } from '../src/import-diagnostics.js';
import { withIntakeLock } from '../src/state/intake-state.js';

test('fixed inbox throws are declared in the shared registry', () => {
  const scopes = [
    { path: 'src/inbox-cli.ts' },
    { path: 'src/inbox.ts' },
    { path: 'src/statement-config.ts' },
    { path: 'src/state/intake-state.ts' },
    { path: 'src/actual.ts', skip: ['readImportConfig', 'parseImportRows'] },
    { path: 'src/importers/reader-registry.ts', only: 'parseAccounts' },
  ];
  const unexpected: string[] = [];
  for (const { path, only, skip } of scopes) {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (ts.isFunctionDeclaration(node) && node.name && skip?.includes(node.name.text)) return;
      const rawError = ts.isNewExpression(node) && ts.isIdentifier(node.expression) && /^(?:Error|\w+Error)$/.test(node.expression.text) &&
        !['StartingBalanceError', 'IntakeDirectoryError'].includes(node.expression.text) && node.arguments?.length;
      const rawWarning = ts.isCallExpression(node) &&
        ['warn', 'options.warn', 'printWarning', 'console.error'].includes(node.expression.getText(source)) &&
        node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]);
      if (rawError || rawWarning) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        unexpected.push(`${path}:${line + 1}`);
      }
      ts.forEachChild(node, visit);
    }
    for (const statement of source.statements) {
      if (!only || (ts.isFunctionDeclaration(statement) && statement.name?.text === only)) visit(statement);
    }
  }
  assert.deepEqual(unexpected, [], 'Use registry messages for inbox failures and warnings');
  const messages = Object.values(importMessages);
  assert.equal(knownImportFailures.size, messages.length);
  assert.ok(messages.every(message => message && !/[\\\p{Cc}]/u.test(message)), 'Registry messages must fit on one literal line');
});

test('nested stages retain precise failures and replace unexpected private errors', async () => {
  await assert.rejects(
    atImportStage('lock', () => atImportStage('intakeRoot', async () => { throw new Error('synthetic private path'); })),
    { message: importMessages.intakeRoot },
  );
  const failure = new ImportFailure('lockHeld');
  failure.message = 'unexpected replacement';
  assert.equal(importFailureMessage(failure, 'lock'), importMessages.lockHeld);
});

test('lock cleanup preserves an earlier registered failure and releases the lock', async t => {
  const state = await mkdtemp(join(tmpdir(), 'bgfin-diagnostics-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  await assert.rejects(
    atImportStage('lock', () => withIntakeLock(state, async () => {
      await unlink(join(state, 'import.lock'));
      throw new ImportFailure('changedDestination');
    })),
    { message: importMessages.changedDestination },
  );
  assert.equal(await withIntakeLock(state, async () => 'reacquired'), 'reacquired');
});
