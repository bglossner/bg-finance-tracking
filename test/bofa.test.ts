import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importIntoActual, readStatementImportConfig } from '../src/actual.js';
import { matchStatement, parseAccounts, readStatement, readStatementFile } from '../src/importers/reader-registry.js';
import type { AccountFamily } from '../src/importers/source-adapter.js';
import { runInbox, runSingleStatement } from '../src/inbox.js';

const depositHeader = 'Date,Description,Amount,Running Bal.';
const cardHeader = 'Posted Date,Reference Number,Payee,Address,Amount';
const parse = (text: string | Buffer, family?: AccountFamily) => readStatement(Buffer.from(text), '.csv', 'bofa', family);
const fixture = (family: AccountFamily, overlap = false) => join('test/fixtures', `bofa-${family}-synthetic${overlap ? '-overlap' : ''}.csv`);
const sharedReferenceFixture = join('test/fixtures', 'bofa-card-shared-reference-synthetic.csv');
const routes = parseAccounts(JSON.stringify({
  deposit: { bank: 'bofa', family: 'deposit', actualAccount: 'Imaginary Deposit', last4: '0003', filename: 'BofA0003_Activity*.csv' },
  card: { bank: 'bofa', family: 'card', actualAccount: 'Imaginary Card', last4: '0004', filename: 'BofA0004_Activity*.csv' },
}));

test('routes by name or alias and checks the optional family against the CSV layout', async () => {
  const deposit = await readFile(fixture('deposit'));
  assert.equal(matchStatement(routes, 'BofA0003_Activity_fake.csv', deposit, '.csv'), 'deposit');
  assert.equal(matchStatement(routes, 'renamed.csv', deposit, '.csv', 'deposit'), 'deposit');
  assert.equal((await readStatementFile(fixture('deposit'), { routes, alias: 'deposit' })).account, 'Imaginary Deposit');
  await assert.rejects(readStatementFile(fixture('deposit'), { routes, alias: 'card' }), /conflicts with the configured account family/);
  await assert.rejects(readStatementFile(fixture('card'), { routes, alias: 'deposit' }), /conflicts with the configured account family/);
  assert.throws(() => parseAccounts(JSON.stringify({ example: { ...routes.get('deposit'), family: 'unknown' } })), /Invalid accounts configuration/);
});

test('reads a deposit summary and opening row, BOM, CRLF, quotes, grouped cents and repeated postings', async () => {
  const raw = await readFile(fixture('deposit'), 'utf8');
  const { rows, balance } = await parse(`\uFEFF${raw.replaceAll('\n', '\r\n')}`, 'deposit');
  assert.deepEqual(balance, { amountMinor: 221944, asOf: '2026-01-05' });
  assert.deepEqual(rows.map(({ postedDate, payee, amountMinor }) => [postedDate, payee, amountMinor]), [
    ['2026-01-02', 'Imaginary wages, "Orbit"', 123456],
    ['2026-01-03', 'Imaginary bus', -250],
    ['2026-01-03', 'Imaginary bus', -250],
    ['2026-01-04', 'Imaginary market', -1012],
  ]);
  assert.match(rows[1].imported_id, /^bofa:deposit:[0-9a-f]{64}:1$/);
  assert.equal(rows[2].imported_id, rows[1].imported_id.replace(/:1$/, ':2'));
  const later = await parse(await readFile(fixture('deposit', true)));
  assert.deepEqual(later.rows.slice(0, 3), rows.slice(1));
});

test('uses the last posting date for an undated summary and a unique closing running balance without a summary', async () => {
  const raw = await readFile(fixture('deposit'), 'utf8');
  const undated = raw.replace('Ending balance as of 01/05/2026', 'Ending balance');
  const expected = { amountMinor: 221944, asOf: '2026-01-04' };
  assert.deepEqual((await parse(undated)).balance, expected);
  assert.deepEqual((await parse(raw.slice(raw.indexOf(depositHeader)))).balance, expected);
  const descending = [
    depositHeader, '01/04/2026,Imaginary item,-1.00,20.00', '01/04/2026,Imaginary return,2.00,21.00',
  ].join('\n');
  assert.deepEqual((await parse(descending)).balance, { amountMinor: 2000, asOf: '2026-01-04' });
  const ambiguous = `${depositHeader}\n01/04/2026,Imaginary one,-1,30\n01/04/2026,Imaginary two,1,31`;
  assert.equal((await parse(ambiguous)).balance, undefined);
  const anchored = `${depositHeader}\n01/04/2026,Beginning balance,,30\n01/04/2026,Imaginary one,1,31\n01/04/2026,Imaginary two,-1,30`;
  assert.deepEqual((await parse(anchored)).balance, { amountMinor: 3000, asOf: '2026-01-04' });
  assert.equal((await parse(anchored.replace('balance,,30', 'balance,,29'))).balance, undefined);
  const missing = `${depositHeader}\n01/01/2026,Beginning balance,,100\n01/02/2026,Imaginary credit,10,\n01/03/2026,Imaginary return,5,115`;
  assert.deepEqual((await parse(missing)).balance, { amountMinor: 11500, asOf: '2026-01-03' });
  assert.equal((await parse(missing.replace('5,115', '5,'))).balance, undefined);
  assert.equal((await parse(missing.replace('5,115', '5,114'))).balance, undefined);
});

test('preserves card signs and opaque reference digits, with no statement balance', async () => {
  const raw = await readFile(fixture('card'), 'utf8');
  const { rows, balance } = await parse(raw);
  assert.equal(balance, undefined);
  assert.deepEqual(rows.map(({ postedDate, payee, amountMinor, imported_id }) => ({ postedDate, payee, amountMinor, imported_id })), [
    { postedDate: '2026-01-02', payee: 'Imaginary Moon, "Supply"', amountMinor: -204000, imported_id: 'bofa:card:000000000000001' },
    { postedDate: '2026-01-03', payee: 'Imaginary payment', amountMinor: 2000, imported_id: 'bofa:card:000000000000002' },
  ]);
});

test('imports a purchase and fee with one reference without quarantining the card CSV', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bgfin-bofa-shared-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'inbox'), { mode: 0o700 });
  const drop = join(root, 'inbox', 'BofA0004_Activity_synthetic.csv');
  await writeFile(drop, await readFile(sharedReferenceFixture));
  const old = new Date('2026-01-05T00:00:00Z');
  await utimes(drop, old, old);
  const imported: string[] = [];
  assert.equal(await runInbox({
    dataRoot: root, repository: process.cwd(), routes, cutoff: '2026-01-01', budgetIdentity: 'synthetic-budget',
    now: new Date('2026-01-06T00:00:00Z'), minimumAgeSeconds: 10, staleDays: 10,
    report() {}, warn() {},
    async importRows(_account, rows) {
      imported.push(...rows.map(row => row.imported_id));
      return { added: rows.length, updated: 0 };
    },
  }), true);
  const quarantine = join(root, 'quarantine');
  const notes = (await readdir(quarantine)).filter(name => name.endsWith('.reason.txt'));
  assert.deepEqual(await Promise.all(notes.map(name => readFile(join(quarantine, name), 'utf8'))), []);
  const feeHash = createHash('sha256').update(JSON.stringify(['2026-01-03', -240, 'Imaginary trip fee', 'Imaginary venue'])).digest('hex');
  assert.deepEqual(imported, [`bofa:card:7:${feeHash}:1`, 'bofa:card:7']);
});

test('assigns stable, distinct IDs to blank card references and preserves real ones', async () => {
  const { rows, balance } = await parse([
    cardHeader,
    '1/3/2026,   , Imaginary ticket , Imaginary venue ,(2.50)',
    '01/03/2026,1,Imaginary ticket,Imaginary venue,-2.50',
    '01/03/2026,,Imaginary ticket,Imaginary venue,-2.5',
    '01/03/2026,,Imaginary ticket,Imaginary other venue,-2.5',
  ].join('\n'), 'card');
  assert.equal(balance, undefined);
  assert.equal(rows.length, 4);
  const hash = createHash('sha256').update(JSON.stringify(['2026-01-03', -250, 'Imaginary ticket', 'Imaginary venue'])).digest('hex');
  assert.equal(rows[0].imported_id, `bofa:card:row:${hash}:1`);
  assert.equal(rows[1].imported_id, 'bofa:card:1');
  assert.equal(rows[2].imported_id, rows[0].imported_id.replace(/:1$/, ':2'));
  assert.match(rows[3].imported_id, /^bofa:card:row:[0-9a-f]{64}:1$/);
  assert.notEqual(rows[3].imported_id, rows[0].imported_id);
  const overlap = await parse([
    cardHeader,
    '01/03/2026,1,Imaginary ticket,Imaginary venue,-2.5',
    '01/03/2026,,Imaginary ticket,Imaginary venue,-2.50',
    '01/03/2026, ,Imaginary ticket,Imaginary venue,-2.5',
  ].join('\n'), 'card');
  assert.deepEqual(overlap.rows, [rows[1], rows[0], rows[2]]);
});

test('rejects malformed statements and unusable reference numbers with fixed messages', async () => {
  const card = await readFile(fixture('card'), 'utf8');
  for (const bad of ['123e2', '=123', '000']) {
    await assert.rejects(parse(card.replace('000000000000002', bad)), /invalid reference number/);
  }
  await assert.rejects(parse([
    cardHeader, '01/03/2026,7,Imaginary fee,Imaginary venue,-2.40',
    '1/3/2026, 7, Imaginary fee , Imaginary venue ,(2.4)',
  ].join('\n')), /identical row with the same reference number/);
  const deposit = await readFile(fixture('deposit'), 'utf8');
  for (const body of [
    'Date,Amount\n01/01/2026,24', deposit.replace('Ending balance as of', 'Unknown figure as of'),
    deposit.replace('Ending balance as of 01/05/2026', 'Ending balance as of 01/03/2026'),
    deposit.replace('Total credits', 'Total debits'), deposit.replace('"1,234.56"', '"1,23.45"'),
    `${depositHeader}\n01/01/2026,Imaginary item,-(1.00),1`, `${depositHeader}\n02/30/2026,Imaginary item,1,1`,
    `${depositHeader}\n01/01/2026,Imaginary item,1.001,1`, `${depositHeader}\n01/01/2026,Imaginary item,90071992547409.92,1`,
    `${cardHeader}\n01/01/2026,000000000000001,"unclosed,,1`, `${cardHeader}\n01/01/2026,000000000000001,Imaginary,1`,
  ]) await assert.rejects(parse(body), /BofA CSV|CSV has an unclosed/);
  await assert.rejects(parse(Buffer.concat([Buffer.from(card), Buffer.of(0xff)])), /not valid UTF-8/);
});

test('chooses the same primary for equal absolute amounts when the input order changes', async () => {
  const pair = [
    '01/03/2026,8,Imaginary first charge,Imaginary venue,-3',
    '01/03/2026,8,Imaginary second charge,Imaginary venue,-3',
  ];
  const forward = await parse([cardHeader, ...pair].join('\n'), 'card');
  const reverse = await parse([cardHeader, ...pair.reverse()].join('\n'), 'card');
  assert.deepEqual(forward.rows, [...reverse.rows].reverse());
  assert.equal(forward.rows.filter(row => row.imported_id === 'bofa:card:8').length, 1);
});

test('rejects an incomplete deposit table when the summary totals or opening balance disagree', async () => {
  const deposit = await readFile(fixture('deposit'), 'utf8');
  for (const body of [
    deposit.trimEnd().split('\n').slice(0, -1).join('\n'),
    deposit.replace(',"2,219.44"\n\n', ',"2,319.44"\n\n'),
    deposit.replace(',,"1,000.00"\n01/02', ',,"2,000.00"\n01/02'),
    deposit.replace('01/01/2026,Beginning balance as of 01/01/2026', '01/01/2026,Beginning balance as of 12/31/2025'),
    `Description,,Summary Amt.\nEnding balance as of 01/05/2026,,1000\n${depositHeader}`,
  ]) await assert.rejects(parse(body), /summary does not match its transaction rows/);
  const impossible = `Description,,Summary Amt.\nBeginning balance as of 01/06/2026,,1000\nEnding balance as of 01/05/2026,,1000\n${depositHeader}`;
  await assert.rejects(parse(impossible), /before its opening balance date/);
  await assert.rejects(parse(deposit.replace('01/01/2026,Beginning balance', '01/06/2026,Beginning balance')),
    /before its opening balance date/);
});

test('a balance-free empty export leaves the next deposit eligible to set its opening balance', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bgfin-bofa-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const empty = join(root, 'empty.csv');
  await writeFile(empty, depositHeader);
  const reports: string[] = [];
  const opening: boolean[] = [];
  const options: Parameters<typeof runSingleStatement>[0] = {
    dataRoot: root, repository: process.cwd(), routes, cutoff: '2026-01-02', budgetIdentity: 'fake-budget',
    report: message => reports.push(message), warn: () => {},
    async importRows(_account, rows, statement) {
      opening.push(statement.setStartingBalance);
      return { added: rows.length, updated: 0 };
    },
  };
  const run = async (path: string) => runSingleStatement(options, await readStatementFile(path, { routes, alias: 'deposit' }));
  assert.deepEqual(await run(empty), { added: 0, updated: 0 });
  assert.match(reports[0], /balance check: skipped/);
  assert.deepEqual(opening, []);
  await run(fixture('deposit'));
  assert.deepEqual(opening, [true]);
});

test('Actual reconciles BofA deposits and deduplicates both layouts across replays and overlaps', {
  skip: process.env.BGFIN_CONTAINER_TESTS !== '1' && 'Requires the Docker job image',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'bgfin-bofa-test-'));
  // Actual may still flush metadata after shutdown resolves.
  process.once('exit', () => rmSync(dataDir, { recursive: true, force: true }));
  const api = await import('@actual-app/api');
  const client = await api.init({ dataDir, verbose: false });
  try {
    await client.send('create-budget', { budgetName: 'Imaginary BofA Reconciliation', avoidUpload: true });
    const offline = {
      ...api, init: async () => client, downloadBudget: async () => {}, sync: async () => {}, shutdown: async () => {},
      async importTransactions(...args: Parameters<typeof api.importTransactions>) {
        assert.notEqual(args[2]?.dryRun, true, 'Reference matching must not execute Actual budget rules');
        return api.importTransactions(...args);
      },
    };
    for (const family of ['deposit', 'card'] as const) {
      const first = await readStatementFile(fixture(family), { routes, alias: family });
      const later = await readStatementFile(fixture(family, true), { routes, alias: family });
      const id = await api.createAccount({ name: first.account, offbudget: false, closed: false });
      const config = readStatementImportConfig({
        ACTUAL_SERVER_URL: 'http://actual-server:5006', ACTUAL_SERVER_PASSWORD: 'fake',
        ACTUAL_CACHE_DIR: '/actual-cache', ACTUAL_BUDGET_SYNC_ID: 'fake-budget',
      }, id);
      const importFile = (statement: typeof first, open = false) => importIntoActual(offline, config, statement.rows, {
        balance: statement.balance, cutoff: '2026-01-02', setStartingBalance: open && Boolean(statement.balance), skipTransactions: false,
      });
      const initial = await importFile(first, true);
      assert.equal(initial.added, family === 'deposit' ? 4 : 2);
      assert.deepEqual(initial.balanceCheck, family === 'deposit' ? { date: '2026-01-05', difference: 0n } : undefined);
      assert.equal((await importFile(first)).added, 0);
      const overlap = await importFile(later);
      assert.equal(overlap.added, 1);
      assert.deepEqual(overlap.balanceCheck, family === 'deposit' ? { date: '2026-01-07', difference: 0n } : undefined);
      assert.equal((await importFile(later)).added, 0);
      const saved = await api.getTransactions(id, '', '');
      assert.equal(saved.filter(row => row.imported_id?.startsWith(`bofa:${family}:`)).length, family === 'deposit' ? 5 : 3);
    }

    const shared = await readFile(sharedReferenceFixture, 'utf8');
    const [, fee, purchase] = shared.trimEnd().split('\n');
    const pair = await parse(shared, 'card');
    const reversed = await parse([cardHeader, purchase, fee].join('\r\n'), 'card');
    const purchaseOnly = await parse([cardHeader, purchase].join('\n'), 'card');
    const feeOnly = await parse([cardHeader, fee].join('\n'), 'card');
    const primaryId = 'bofa:card:7';
    async function syntheticCardAccount(scenario: string) {
      const id = await api.createAccount({ name: `Imaginary ${scenario}`, offbudget: false, closed: false });
      const config = readStatementImportConfig({
        ACTUAL_SERVER_URL: 'http://actual-server:5006', ACTUAL_SERVER_PASSWORD: 'fake',
        ACTUAL_CACHE_DIR: '/actual-cache', ACTUAL_BUDGET_SYNC_ID: 'fake-budget',
      }, id);
      const importFile = (statement: typeof pair) => importIntoActual(offline, config, statement.rows, {
        cutoff: '2026-01-01', setStartingBalance: false, skipTransactions: false,
      });
      return { id, importFile };
    }
    for (const [scenario, first] of [
      ['Both first', undefined], ['Purchase first', purchaseOnly], ['Fee first', feeOnly],
    ] as const) {
      const { id, importFile } = await syntheticCardAccount(scenario);
      if (first) assert.deepEqual(await importFile(first), { added: 1, updated: 0 });
      assert.deepEqual(await importFile(pair), { added: first ? 1 : 2, updated: 0 });
      for (const overlap of [pair, reversed, purchaseOnly, feeOnly]) {
        assert.deepEqual(await importFile(overlap), { added: 0, updated: 0 });
      }
      const saved = (await api.getTransactions(id, '', '')).filter(row => row.imported_id?.startsWith(primaryId));
      assert.equal(saved.length, 2);
      assert.equal(saved.find(row => row.imported_id === primaryId)?.amount, scenario === 'Fee first' ? -240 : -8000);
    }
    const { id, importFile } = await syntheticCardAccount('Ambiguous prior');
    const first = '01/03/2026,9,Imaginary same charge,Imaginary first address,-3';
    const other = first.replace('first address', 'other address');
    await api.addTransactions(id, [{ date: '2026-01-03', amount: -300, imported_id: 'bofa:card:9',
      imported_payee: 'Imaginary Same Charge' }]);
    await assert.rejects(importFile(await parse([cardHeader, first, other].join('\n'), 'card')), /BofA card reference could not be matched safely/);
    const saved = (await api.getTransactions(id, '', '')).filter(row => row.imported_id?.startsWith('bofa:card:9'));
    assert.deepEqual(saved.map(row => row.imported_id), ['bofa:card:9']);

    const unicode = await syntheticCardAccount('Unicode source payees');
    const unicodeFile = await parse([
      cardHeader, '01/03/2026,10,ẞ-shop,Imaginary venue,-3', '01/04/2026,11,µ-shop,Imaginary venue,-4',
      '01/05/2026,12,İstanbul Market,Imaginary venue,-5', '01/06/2026,13,K-shop,Imaginary venue,-6',
      '01/07/2026,14,NextXjs Shop,Imaginary venue,-7',
    ].join('\n'), 'card');
    assert.equal((await api.importTransactions(unicode.id, unicodeFile.rows.map(row => ({
      account: unicode.id, date: row.postedDate, amount: row.amountMinor, imported_id: row.imported_id, payee_name: row.payee,
    })))).added.length, 5);
    assert.deepEqual(await unicode.importFile(unicodeFile), { added: 0, updated: 0 });

    const payeePair = await syntheticCardAccount('Distinct normalized payees');
    const street = '01/03/2026,15,Straße Market,Imaginary venue,-3';
    const otherStreet = street.replace('Straße', 'Strasse');
    assert.equal((await api.importTransactions(payeePair.id, [{ account: payeePair.id, date: '2026-01-03',
      amount: -300, imported_id: 'bofa:card:15', payee_name: 'Straße Market' }])).added.length, 1);
    await assert.rejects(payeePair.importFile(await parse([cardHeader, otherStreet].join('\n'), 'card')), /BofA card reference could not be matched safely/);
    assert.deepEqual(await payeePair.importFile(await parse([cardHeader, street, otherStreet].join('\n'), 'card')), { added: 1, updated: 0 });

    const rulePair = await syntheticCardAccount('Rule changes saved imported payee');
    await api.createRule({
      stage: 'default', conditionsOp: 'and', conditions: [{ op: 'is', field: 'imported_payee', value: 'Imaginary Source Shop' }],
      actions: [{ op: 'set', field: 'imported_payee', value: 'Imaginary Other Shop' }],
    });
    const source = '01/03/2026,16,Imaginary Source Shop,Imaginary venue,-3';
    const different = source.replace('Source Shop', 'Other Shop');
    assert.deepEqual(await rulePair.importFile(await parse([cardHeader, source].join('\n'), 'card')), { added: 1, updated: 0 });
    const prior = (await api.getTransactions(rulePair.id, '', '')).find(row => row.imported_id === 'bofa:card:16');
    assert.equal(prior?.imported_payee, 'Imaginary Other Shop');
    assert.ok(prior?.raw_synced_data?.includes('bgfinBofaCardContentId'));
    await assert.rejects(rulePair.importFile(await parse([cardHeader, different].join('\n'), 'card')), /BofA card reference could not be matched safely/);
    assert.deepEqual(await rulePair.importFile(await parse([cardHeader, source, different].join('\n'), 'card')), { added: 1, updated: 0 });

    const duplicated = await syntheticCardAccount('Duplicate saved IDs');
    await api.addTransactions(duplicated.id, [
      { date: '2026-01-03', amount: -240, imported_id: primaryId, payee_name: 'Imaginary trip fee' },
      { date: '2026-01-03', amount: -8000, imported_id: primaryId, payee_name: 'Imaginary trip purchase' },
    ]);
    await assert.rejects(duplicated.importFile(pair), /BofA card reference could not be matched safely/);
  } finally {
    await api.shutdown();
  }
});
