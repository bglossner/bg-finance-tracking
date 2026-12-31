import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importIntoActual, readStatementImportConfig } from '../src/actual.js';
import { matchStatement, parseAccounts, readStatementFile } from '../src/importers/reader-registry.js';
import { parseTargetAccountSummary, parseTargetActivity, targetQfx } from '../src/importers/target-qfx.js';

const alias = 'synthetic-target';
const accountName = 'Imaginary Target Card';
const routes = parseAccounts(JSON.stringify({
  [alias]: { bank: 'target', actualAccount: accountName, last4: '0007', filename: 'Target0007_Activity*.[qQ][fF][xX]' },
}));
const chaseRoute = { actualAccount: 'Imaginary Chase Card', last4: '0007', filename: 'Chase0007_Activity*.[qQ][fF][xX]' };
const both = new Map([...routes, ...parseAccounts(JSON.stringify({ chase: chaseRoute }))]);
const chaseFilename = 'Chase0007_Activity_2026-01-01_2026-01-06.qfx';

const env = {
  ACTUAL_SERVER_URL: 'http://actual-server:5006', ACTUAL_SERVER_PASSWORD: 'fake',
  ACTUAL_CACHE_DIR: '/actual-cache', ACTUAL_BUDGET_SYNC_ID: 'fake-budget',
};

test('refuses automatic routing when the filename and embedded bank disagree', async () => {
  const qfx = await targetQfx([], '0007', '2026-01-01', '2026-01-06');
  assert.ok(qfx.text);
  const contents = Buffer.from(qfx.text);
  assert.throws(() => matchStatement(both, chaseFilename, contents, '.qfx'), /Ambiguous|conflicts/);
  assert.throws(() => matchStatement(parseAccounts(JSON.stringify({ chase: chaseRoute })), chaseFilename, contents, '.qfx'),
    /bank conflicts/);
  assert.equal(matchStatement(both, chaseFilename, contents, '.qfx', alias), alias);
});

test('preserves a Chase FITID that happens to start with the Target prefix', {
  skip: process.env.BGFIN_CONTAINER_TESTS !== '1' && 'Requires the Docker job image (npm run test:container)',
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'bgfin-chase-fitid-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const chase = await readFile('test/fixtures/card-synthetic.qfx', 'utf8');
  const path = join(temp, chaseFilename);
  await writeFile(path, chase.replace(/<ACCTID>[^<\r\n]+/, '<ACCTID>0007')
    .replace('fake-card-1', 'target:legacy-test'));
  const result = await readStatementFile(path, { routes: both });
  assert.equal(result.alias, 'chase');
  assert.equal(result.rows[0].imported_id, 'target:legacy-test');
});

test('Actual parses, routes and deduplicates generated Target QFX and overlapping exports', {
  skip: process.env.BGFIN_CONTAINER_TESTS !== '1' && 'Requires the Docker job image (npm run test:container)',
}, async () => {
  const fixture = parseTargetActivity(await readFile('test/fixtures/target-transactions-synthetic.json', 'utf8'));
  const summary = parseTargetAccountSummary(await readFile('test/fixtures/target-accounts-synthetic.json', 'utf8'));
  const temp = await mkdtemp(join(tmpdir(), 'bgfin-target-test-'));
  process.once('exit', () => rmSync(temp, { recursive: true, force: true }));
  const save = async (transactions: typeof fixture.transactions, from: string, to: string, balance?: number) => {
    const qfx = await targetQfx(transactions, '0007', from, to, balance);
    assert.ok(qfx.text);
    const path = join(temp, `Target0007_Activity_${from}_${to}.qfx`);
    await writeFile(path, qfx.text);
    return path;
  };
  const original = await save(fixture.transactions, '2026-01-01', '2026-01-06');
  const overlapping = await save(fixture.transactions.slice(1).reverse(), '2026-01-04', '2026-01-06');
  const initial = await readStatementFile(original, { routes });
  const overlap = await readStatementFile(overlapping, { routes });
  assert.equal(initial.alias, alias);
  assert.equal(initial.account, accountName);
  assert.equal(initial.balance, undefined);
  const withDebt = await save(fixture.transactions, '2026-01-01', '2026-01-07', summary.accounts[0].currentBalanceAmount);
  const withCredit = await save(fixture.transactions, '2026-01-01', '2026-01-08', summary.accounts[1].currentBalanceAmount);
  assert.deepEqual((await readStatementFile(withDebt, { routes })).balance, { asOf: '2026-01-07', amountMinor: -321 });
  const credit = await readStatementFile(withCredit, { routes });
  assert.deepEqual(credit.balance, { asOf: '2026-01-08', amountMinor: 64 });
  assert.deepEqual(credit.rows, initial.rows);
  assert.deepEqual(initial.rows.map(row => row.amountMinor), [-123, 234, -12, -12, -23]);
  assert.equal(initial.rows[0].postedDate, '2026-01-03');
  assert.equal(initial.rows[0].payee, 'Imaginary Café & <sample> "quote" \'test\'');
  assert.equal(new Set(initial.rows.map(row => row.imported_id)).size, 5);
  assert.deepEqual(new Set(overlap.rows.map(row => row.imported_id)), new Set(initial.rows.slice(1).map(row => row.imported_id)));
  await assert.rejects(readStatementFile('test/fixtures/card-synthetic.qfx', { routes, alias }), /conflicts/);
  const chase = await readFile('test/fixtures/card-synthetic.qfx', 'utf8');
  const sameSuffix = Buffer.from(chase.replace(/<ACCTID>[^<\r\n]+/, '<ACCTID>0007'));
  const targetQfxBytes = await readFile(original);
  assert.equal(matchStatement(both, 'renamed.qfx', targetQfxBytes, '.qfx'), alias);
  assert.equal(matchStatement(both, 'renamed.qfx', sameSuffix, '.qfx'), 'chase');
  assert.throws(() => matchStatement(both, original, targetQfxBytes, '.qfx', 'chase'), /bank conflicts/);
  assert.throws(() => matchStatement(both, original, sameSuffix, '.qfx', alias), /bank conflicts/);
  const wrongFitId = join(temp, 'Target0007_Activity_bad-fitid.qfx');
  await writeFile(wrongFitId, targetQfxBytes.toString('utf8').replace('target:fake-sale', 'fake-sale'));
  await assert.rejects(readStatementFile(wrongFitId, { routes }), /invalid Target FITID/);

  const api = await import('@actual-app/api');
  const client = await api.init({ dataDir: temp, verbose: false });
  try {
    await client.send('create-budget', { budgetName: 'Synthetic Target', avoidUpload: true });
    const accountId = await api.createAccount({ name: accountName, closed: false, offbudget: false });
    const budget = { ...api, init: async () => client, downloadBudget: async () => {}, sync: async () => {}, shutdown: async () => {} };
    const config = readStatementImportConfig(env, accountName);
    const ingest = (statement: typeof initial) => importIntoActual(budget, config, statement.rows, {
      cutoff: '2026-01-01', balance: statement.balance, setStartingBalance: false, skipTransactions: false,
    });
    assert.deepEqual(await ingest(initial), { added: 5, updated: 0 });
    assert.deepEqual(await ingest(initial), { added: 0, updated: 0 });
    assert.deepEqual(await ingest(overlap), { added: 0, updated: 0 });
    assert.deepEqual(await ingest(credit), {
      added: 0, updated: 0, balanceCheck: { date: '2026-01-08', difference: 0n },
    });
    assert.equal((await api.getTransactions(accountId, '', '')).length, 5);
  } finally {
    await api.shutdown();
  }
});
