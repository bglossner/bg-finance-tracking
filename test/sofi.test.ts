import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importIntoActual, readStatementImportConfig } from '../src/actual.js';
import { matchStatement, parseAccounts, readStatement, readStatementFile } from '../src/importers/reader-registry.js';

const header = 'Date,Description,Type,Amount,Current balance,Status';
const parse = (text: string | Buffer) => readStatement(Buffer.from(text), '.csv', 'sofi');
const fixture = (name: string) => join('test/fixtures', name);
const routes = parseAccounts(JSON.stringify({
  chase: { actualAccount: 'Imaginary Chase', last4: '0001', filename: 'Chase0001_Activity*' },
  sofi: { actualAccount: 'Imaginary SoFi', last4: '0001', filename: 'SoFi0001_Activity*.csv', bank: 'sofi' },
}));

test('selects SoFi from a filename or explicit alias and keeps QFX suffix routing to Chase', async () => {
  const sofi = await readFile(fixture('sofi-synthetic.csv'));
  assert.equal(matchStatement(routes, 'SoFi0001_Activity_fake.csv', sofi, '.csv'), 'sofi');
  assert.equal((await readStatementFile(fixture('sofi-synthetic.csv'), { routes, alias: 'sofi' })).account, 'Imaginary SoFi');
  const qfx = Buffer.from((await readFile(fixture('checking-synthetic.qfx'), 'utf8')).replace('0000001234', '0000000001'));
  assert.equal(matchStatement(routes, 'renamed.qfx', qfx, '.qfx'), 'chase');
  assert.throws(() => matchStatement(routes, 'renamed.qfx', qfx, '.qfx', 'sofi'), /Unsupported file extension/);
  for (const bank of ['unknown', 'constructor', null]) {
    assert.throws(() => parseAccounts(JSON.stringify({ sofi: { ...routes.get('sofi'), bank } })), /Invalid accounts/);
  }
});

test('parses BOM, CRLF, normalized headers and dates, quotes, signed cents and a transfer', async () => {
  const text = await readFile(fixture('sofi-synthetic.csv'), 'utf8');
  const input = '\uFEFF' + text.replace(header, ' DATE , " DESCRIPTION " ,type,AmOuNt,  Current Balance , STATUS ')
    .replace('2026-01-03', ' 2026-01-03 ').replaceAll('\n', '\r\n');
  const { rows, balance, skippedPending } = await parse(input);
  assert.equal(skippedPending, 1);
  assert.deepEqual(balance, { amountMinor: 10440, asOf: '2026-01-04' });
  assert.deepEqual(rows.map(({ amountMinor, payee, postedDate }) => [amountMinor, payee, postedDate]), [
    [-420, 'Imaginary Transfer', '2026-01-04'], [-70, 'Imaginary Cart, "Orbit"', '2026-01-04'],
    [-70, 'Imaginary Cart, "Orbit"', '2026-01-04'], [1000, 'Imaginary Pay', '2026-01-03'],
  ]);
  assert.match(rows[1].imported_id, /^sofi:[0-9a-f]{64}:1$/);
  assert.equal(rows[2].imported_id, rows[1].imported_id.replace(/:1$/, ':2'));
  assert.deepEqual(rows, (await parse(text)).rows);
  const multiline = 'Status,Amount,Type,Current balance,Description,Date\n' +
    ' posted ,+1.23,TRANSFER,1.23,"Imaginary\nTransfer",2026-01-03';
  const { rows: multilineRows } = await parse(multiline);
  assert.deepEqual(multilineRows.map(row => [row.amountMinor, row.payee]), [[123, 'Imaginary\nTransfer']]);
  assert.deepEqual((await parse(multiline.replaceAll('\n', '\r\n'))).rows, multilineRows);
});

test('rejects wrong headers and invalid CSV, dates, and amounts without quoting rows', async () => {
  for (const text of [
    header.replace('Status', 'Secret synthetic header'), header.replace(',Status', ''), `${header},Date`,
    header.replace('Status', 'Date'), `${header}\n2099-05-01,"Imaginary unclosed,TRANSFER,-1.23,0,Posted`,
    `${header}\n2099-05-01,"Imaginary"junk,TRANSFER,-1.23,0,Posted`,
    `${header}\n2099-05-01,Imaginary,TRANSFER,-1.23,Posted`,
    `${header}\n2099-02-30,Imaginary,TRANSFER,-1.23,0,Posted`,
    `${header}\n2099-05-01,Imaginary,TRANSFER,-1.234,0,Posted`,
  ]) await assert.rejects(parse(text), { name: 'Error', message: /^(Unrecognized CSV headers\.|CSV has |A CSV row |SoFi CSV has )/ });
  await assert.rejects(parse(Buffer.concat([Buffer.from(header), Buffer.of(0xff)])), /not valid UTF-8/);
});

test('uses only posted running balances and skips differing endpoints with ambiguous order', async () => {
  const [_, ...lines] = (await readFile(fixture('sofi-synthetic.csv'), 'utf8')).trimEnd().split('\n');
  const reversed = await parse([header, ...lines.reverse()].join('\n'));
  assert.deepEqual(reversed.balance, { amountMinor: 10440, asOf: '2026-01-04' });
  const latest = [
    '2099-05-01,Imaginary Return,TRANSFER,1,6,Posted',
    '2099-05-01,Imaginary Pay,TRANSFER,-1,5,Posted',
  ];
  const ambiguous = await parse([header, ...latest].join('\n'));
  assert.equal(ambiguous.rows.length, 2);
  assert.equal(ambiguous.balance, undefined);
  const withPriorDay = await parse([header, ...latest, '2099-04-30,Imaginary Deposit,TRANSFER,1,6,Posted'].join('\n'));
  assert.deepEqual(withPriorDay.balance, { asOf: '2099-05-01', amountMinor: 600 });
  const withPriorChain = await parse([
    header, ...latest, ...latest.map(row => row.replace('2099-05-01', '2099-04-30')),
    '2099-04-29,Imaginary Deposit,TRANSFER,1,6,Posted',
  ].join('\n'));
  assert.deepEqual(withPriorChain.balance, { asOf: '2099-05-01', amountMinor: 600 });
  const pending = await parse(`${header}\n,,TRANSFER,,,Pending\n,,TRANSFER,,,In Progress\n,,TRANSFER,,,Imaginary Future Status`);
  assert.deepEqual(pending.rows, []);
  assert.equal(pending.balance, undefined);
  assert.equal(pending.skippedPending, 3);
});

test('Actual deduplicates SoFi overlaps and imports a pending row only after it posts', {
  skip: process.env.BGFIN_CONTAINER_TESTS !== '1' && 'Requires the Docker job image',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'bgfin-sofi-test-'));
  process.once('exit', () => rmSync(dataDir, { recursive: true, force: true }));
  const first = await readStatementFile(fixture('sofi-synthetic.csv'), { routes, alias: 'sofi' });
  const later = await readStatementFile(fixture('sofi-synthetic-overlap.csv'), { routes, alias: 'sofi' });
  const api = await import('@actual-app/api');
  const client = await api.init({ dataDir, verbose: false });
  try {
    await client.send('create-budget', { budgetName: 'Imaginary SoFi Reconciliation', avoidUpload: true });
    const id = await api.createAccount({ name: first.account, offbudget: false, closed: false });
    const offline = { ...api, init: async () => client, downloadBudget: async () => {}, sync: async () => {}, shutdown: async () => {} };
    const config = readStatementImportConfig({
      ACTUAL_SERVER_URL: 'http://actual-server:5006', ACTUAL_SERVER_PASSWORD: 'fake',
      ACTUAL_CACHE_DIR: '/actual-cache', ACTUAL_BUDGET_SYNC_ID: 'fake-budget',
    }, id);
    const importFile = (statement: typeof first, setStartingBalance = false) => importIntoActual(offline, config, statement.rows, {
      balance: statement.balance, cutoff: '2026-01-03', setStartingBalance, skipTransactions: false,
    });
    assert.deepEqual(await importFile(first, true), { added: 4, updated: 0, balanceCheck: { date: '2026-01-04', difference: 0n } });
    assert.equal((await importFile(first)).added, 0);
    assert.deepEqual(await importFile(later), { added: 2, updated: 0, balanceCheck: { date: '2026-01-06', difference: 0n } });
    assert.equal((await importFile(later)).added, 0);
    const saved = await api.getTransactions(id, '', '');
    assert.equal(saved.filter(row => row.imported_id === later.rows[1].imported_id).length, 1);
    assert.equal(saved.filter(row => row.imported_id?.startsWith('sofi:')).length, 6);
  } finally {
    await api.shutdown();
  }
});
