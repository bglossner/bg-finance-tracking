import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const generated = readFileSync(new URL('../../userscripts/target-qfx-download.user.js', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../userscripts/adapters/target.js', import.meta.url), 'utf8');
const home = readFileSync(new URL('fixtures/target-home.html', import.meta.url), 'utf8');
const fixture = JSON.parse(readFileSync(new URL('../fixtures/target-transactions-synthetic.json', import.meta.url), 'utf8'));
const accountsFixture = JSON.parse(readFileSync(new URL('../fixtures/target-accounts-synthetic.json', import.meta.url), 'utf8'));
const origin = 'https://mytargetcirclecard.target.com';
const summaryPath = '/services/api/accounts/v1/accountsummary';
const activityPath = '/services/api/transactions/v1/dtlpostedtransactions';
const from = '2026-01-01';
const to = '2026-01-06';

function load({
  html = home, globals = { bankId: 'fake-target-bank' }, activity = fixture,
  summary = () => accountsFixture, today = '2026-01-07',
} = {}) {
  const module = { exports: {} };
  const window = { GLOBAL_VARIABLES: globals };
  class LocalDate extends Date {
    constructor(...args) { super(...(args.length ? args : [`${today}T12:00:00`])); }
  }
  runInNewContext(generated, { module, window, Response, TextDecoder, TextEncoder, crypto: webcrypto, Date: LocalDate });
  const requests = [];
  const reply = value => typeof value === 'string' || value instanceof Uint8Array ? new Response(value) : Response.json(value);
  const ctx = {
    async request(spec) {
      requests.push(spec);
      if (spec.path === '/home') return new Response(html);
      if (spec.path === summaryPath) return reply(summary());
      assert.equal(spec.path, activityPath);
      return reply(activity);
    },
    parseHtml(text) {
      return {
        querySelectorAll(selector) {
          const name = /^input\[name="([A-Za-z-]+)"\]$/.exec(selector)?.[1];
          assert.ok(name);
          return [...text.matchAll(/<input\b([^>]*)>/g)]
            .filter(([, attrs]) => attrs.includes(`name="${name}"`))
            .map(([, attrs]) => ({ getAttribute: key => new RegExp(`\\b${key}="([^"]*)"`).exec(attrs)?.[1] ?? null }));
        },
      };
    },
  };
  return { ...module.exports, ctx, requests };
}

const fitIds = qfx => [...qfx.matchAll(/<FITID>([^<]+)<\/FITID>/g)].map(([, id]) => id);

test('matches only the Target origin and reads the token from a fresh home HTML response', async () => {
  const { targetAdapter, ctx, requests } = load();
  assert.deepEqual(generated.match(/^\/\/ @match\s+.*$/gm), [`// @match        ${origin}/*`]);
  assert.match(generated, /^\/\/ @grant\s+none$/m);
  assert.doesNotMatch(generated, /^\/\/ @connect\b/m);
  assert.deepEqual(Array.from(targetAdapter.origins), [origin]);
  assert.equal(/^\/\/ @launchUrl\s+(\S+)$/m.exec(source)?.[1], `${origin}/home`);
  assert.ok(targetAdapter.isReadyPage(new URL(`${origin}/home`)));
  assert.ok(targetAdapter.isReadyPage(new URL(`${origin}/account/transaction-history`)));
  assert.ok(!targetAdapter.isReadyPage(new URL(`${origin}/login`)));
  const [account] = await targetAdapter.listAccounts(ctx);
  const response = await targetAdapter.fetchDownload(ctx, account, from, to);
  assert.ok(response.ok);
  assert.deepEqual(requests.map(({ path, method }) => [path, method]), [
    ['/home', 'GET'], [summaryPath, 'GET'], ['/home', 'GET'], [summaryPath, 'GET'], [activityPath, 'POST'],
  ]);
  const request = requests.at(-1);
  for (const summary of requests.filter(({ path }) => path === summaryPath)) {
    assert.equal(summary.body, undefined);
    assert.equal(summary.headers.bankid, request.headers.bankid);
    assert.equal(summary.headers['x-csrf-token'], request.headers['x-csrf-token']);
  }
  assert.equal(request.headers.bankid, 'fake-target-bank');
  assert.equal(request.headers['x-csrf-token'], 'fake-target-csrf');
  assert.match(request.headers.activitydatetime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.deepEqual(JSON.parse(request.body), {
    transactionDate: from, transactionDateEnd: to, transactionDateRelationalOperator: 'BETWEEN',
    pageNumber: 1, readCount: 1000, flexLinePay: false, customerExternalIdentifier: 'fake-target-account-one',
  });
  assert.ok(requests.every(spec => spec.allowSameOriginRedirect === undefined));
});

test('formats posted dates, correct card signs and escaped text as validated QFX', async () => {
  const { targetAdapter, ctx } = load();
  const [account] = await targetAdapter.listAccounts(ctx);
  const download = await targetAdapter.fetchDownload(ctx, account, from, to);
  const qfx = await download.text();
  assert.match(qfx, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<\?OFX OFXHEADER="200"/);
  assert.match(qfx, /<DTPOSTED>20260103<\/DTPOSTED><TRNAMT>-1.23<\/TRNAMT>/);
  assert.match(qfx, /<DTPOSTED>20260104<\/DTPOSTED><TRNAMT>2.34<\/TRNAMT>/);
  assert.match(qfx, /<DTPOSTED>20260105<\/DTPOSTED><TRNAMT>-0.12<\/TRNAMT>/);
  assert.match(qfx, /Imaginary Café &amp; &lt;sample&gt; &quot;quote&quot; &apos;test&apos;/);
  assert.doesNotMatch(qfx, /LEDGERBAL|fake-target-(?:csrf|account|bank)|XXXX000[89]/);
  assert.deepEqual({ ...targetAdapter.validateResponse(qfx, account, from, to) }, { ok: true });
  assert.equal(targetAdapter.filename(account, from, to), 'Target0007_Activity_2026-01-01_2026-01-06.qfx');
});

test('keeps interest occurrence IDs stable across reordered and overlapping whole-day exports', async () => {
  const getIds = async transactions => {
    const { targetAdapter, ctx } = load({ activity: { ...fixture, transactions } });
    const [account] = await targetAdapter.listAccounts(ctx);
    return fitIds(await (await targetAdapter.fetchDownload(ctx, account, from, to)).text());
  };
  const rows = fixture.transactions;
  const hash = createHash('sha256').update(JSON.stringify(['2026-01-05', -12, 'Imaginary interest', 'Interest'])).digest('hex');
  const expected = ['target:fake-sale', 'target:fake-payment', `target:row:${hash}:1`, `target:row:${hash}:2`];
  const ids = await getIds(rows);
  assert.deepEqual(ids.slice(0, 4), expected);
  assert.equal(new Set(ids).size, rows.length);
  assert.deepEqual(await getIds([rows[4], rows[2], rows[3]]), [ids[4], ids[2], ids[3]]);
  assert.deepEqual(await getIds([rows[0], ...rows]), ids);
});

test('renders identical fingerprinted postings consistently when only merchant descriptions differ', async () => {
  const interest = fixture.transactions[2];
  const alternate = { ...interest, merchantDescription: 'Imaginary alternate merchant title' };
  const download = async transactions => {
    const { targetAdapter, ctx } = load({ activity: { ...fixture, transactions } });
    const [account] = await targetAdapter.listAccounts(ctx);
    return (await targetAdapter.fetchDownload(ctx, account, from, to)).text();
  };
  assert.equal(await download([alternate, interest]), await download([interest, alternate]));
});

test('shows a clear refusal for a missing or conflicting CSRF token', async () => {
  for (const html of [
    home.replace('ecs-csrf-value', 'other'),
    home.replace('</body>', '<input name="ecs-csrf-value" value="fake-conflict"></body>'),
  ]) {
    const { targetAdapter, ctx, requests } = load({ html });
    assert.deepEqual({ ...await targetAdapter.listAccounts(ctx) }, { reason: 'missing-csrf-token' });
    assert.match(targetAdapter.validationMessage('missing-csrf-token'), /CSRF token/);
    assert.deepEqual({ ...await targetAdapter.fetchDownload(ctx, {}, from, to) }, { reason: 'missing-csrf-token' });
    assert.ok(requests.every(spec => spec.path === '/home'));
  }
});

test('uses each summary entry for one masked account row and selects the matching transaction identifier', async () => {
  const { targetAdapter, ctx, requests } = load({
    globals: { bankId: 'fake-target-bank', customerExternalIdentifier: 'fake-unused-global' },
  });
  const accounts = await targetAdapter.listAccounts(ctx);
  assert.deepEqual(Array.from(accounts, account => account.label), ['Credit card …0007', 'Credit card …0008', 'Credit card …0009']);
  assert.equal(new Set(accounts.map(account => account.key)).size, 3);
  const hash = createHash('sha256').update('bgfin.target.v1.' +
    JSON.stringify(['fake-target-bank', 'fake-target-account-two'])).digest('hex');
  assert.equal(accounts[1].key, hash + '.0008');
  const qfx = await (await targetAdapter.fetchDownload(ctx, accounts[1], from, to)).text();
  assert.equal(JSON.parse(requests.at(-1).body).customerExternalIdentifier, 'fake-target-account-two');
  assert.match(qfx, /<ACCTID>0008<\/ACCTID>/);
  assert.doesNotMatch(qfx, /fake-target-account|00\*+/);
  assert.equal(fitIds(qfx).length, fixture.transactions.length);
});

test('fails closed for malformed entries and ambiguous account routing', async () => {
  const [account, second] = accountsFixture.accounts;
  const raw = JSON.stringify(accountsFixture);
  for (const summary of [
    {}, { accounts: {} }, { accounts: [null] },
    ...['00******000', '00******00077', '0000007', 'AB******0007', '00******0007\n']
      .map(maskedValue => ({ accounts: [second, { ...account, accountIdentifier: { maskedValue } }] })),
    { accounts: [{ ...account, customerExternalIdentifier: undefined }] },
    { accounts: [{ ...account, customerExternalIdentifier: ' ' }] },
    { accounts: [{ ...account, currentBalanceAmount: null }] },
    { accounts: [{ ...account, currentBalanceAmount: '3.21' }] },
    raw.replace('3.21', '3.21000000000000001'),
    raw.replace('3.21', '90071992547409.92'),
  ]) {
    const { targetAdapter, ctx, requests } = load({ summary: () => summary });
    assert.deepEqual({ ...await targetAdapter.listAccounts(ctx) }, { reason: 'invalid-account-summary' });
    assert.match(targetAdapter.validationMessage('invalid-account-summary'), /invalid account summary/);
    assert.ok(!requests.some(spec => spec.path === activityPath));
  }

  for (const pair of [
    [account, { ...second, customerExternalIdentifier: account.customerExternalIdentifier }],
    [account, { ...second, accountIdentifier: account.accountIdentifier }],
  ]) {
    const { targetAdapter, ctx } = load({ summary: () => ({ accounts: pair }) });
    assert.deepEqual({ ...await targetAdapter.listAccounts(ctx) }, { reason: 'ambiguous-account-summary' });
  }
});

test('refuses a selected account that disappeared from the fresh account summary', async () => {
  let summary = accountsFixture;
  const { targetAdapter, ctx, requests } = load({ summary: () => summary });
  const [account] = await targetAdapter.listAccounts(ctx);
  summary = { accounts: accountsFixture.accounts.slice(1) };
  assert.deepEqual({ ...await targetAdapter.fetchDownload(ctx, account, from, to) }, { reason: 'wrong-account' });
  assert.ok(!requests.some(spec => spec.path === activityPath));
});

test('adds the fresh signed ledger balance only for an export ending today in local time', async () => {
  let summary = JSON.stringify(accountsFixture);
  const { targetAdapter, ctx } = load({ today: to, summary: () => summary });
  const accounts = await targetAdapter.listAccounts(ctx);
  summary = summary.replace('3.21', '4.3200');
  for (const [account, balance] of accounts.map((a, i) => [a, ['-4.32', '0.64', '0.00'][i]])) {
    const qfx = await (await targetAdapter.fetchDownload(ctx, account, from, to)).text();
    assert.ok(qfx.includes(`<LEDGERBAL><BALAMT>${balance}</BALAMT><DTASOF>20260106</DTASOF></LEDGERBAL>`));
    assert.deepEqual({ ...targetAdapter.validateResponse(qfx, account, from, to) }, { ok: true });
  }

  const past = load({ today: '2026-01-07' });
  const [historical] = await past.targetAdapter.listAccounts(past.ctx);
  const qfx = await (await past.targetAdapter.fetchDownload(past.ctx, historical, from, to)).text();
  assert.doesNotMatch(qfx, /LEDGERBAL/);
});

test('declines conflicting, malformed and out-of-range activity without an export', async () => {
  const [sale] = fixture.transactions;
  for (const [activity, reason] of [
    [{ ...fixture, transactions: [sale, { ...sale, transactionAmount: 4.56 }] }, 'transaction-conflict'],
    [{ ...fixture, transactions: [{ ...sale, postDate: '2026-02-30' }] }, 'invalid-activity'],
    [{ ...fixture, transactions: [{ ...sale, postDate: '2026-01-07' }] }, 'outside-date-range'],
    [{ ...fixture, transactions: [{ ...sale, description: '\x01' }] }, 'invalid-activity'],
    [JSON.stringify(fixture).replace('1.23', '1.23000000000000001'), 'invalid-activity'],
    [Buffer.from(JSON.stringify(fixture).replace('Café', 'Cafÿ'), 'latin1'), 'invalid-activity'],
  ]) {
    const { targetAdapter, ctx } = load({ activity });
    const [account] = await targetAdapter.listAccounts(ctx);
    assert.deepEqual({ ...await targetAdapter.fetchDownload(ctx, account, from, to) }, { reason });
  }
});

test('requires transaction amounts to be JSON numbers', async () => {
  const [sale] = fixture.transactions;
  const activity = { ...fixture, transactions: [{ ...sale, transactionAmount: ' +1.23 ' }] };
  const { targetAdapter, ctx } = load({ activity });
  const [account] = await targetAdapter.listAccounts(ctx);
  const result = await targetAdapter.fetchDownload(ctx, account, from, to);
  assert.deepEqual({ ...result }, { reason: 'invalid-activity' });
});

test('makes one activity request and uses the row count as the only limit guard', async () => {
  const pagination = { pageNumber: 1 };
  const [sale] = fixture.transactions;
  const distinctRows = size => Array.from({ length: size }, (_, i) => ({ ...sale, transactionId: `fake-sale-${i}` }));
  for (const count of [999, 1000, 1001]) {
    const { targetAdapter, ctx, requests } = load({
      activity: { ...fixture, pagination, transactions: distinctRows(count) },
    });
    assert.equal(targetAdapter.retryOnRequestFailure, false);
    const [account] = await targetAdapter.listAccounts(ctx);
    const response = await targetAdapter.fetchDownload(ctx, account, from, to);
    assert.equal(requests.filter(spec => spec.path === activityPath).length, 1);
    if (count < 1000) {
      const qfx = await response.text();
      assert.equal(fitIds(qfx).length, count);
    } else {
      assert.deepEqual({ ...response }, { reason: 'capped-activity' });
      assert.equal(targetAdapter.validationMessage('capped-activity'),
        'Target returned the 1000-row limit; download a shorter date range');
    }
  }
});

test('reports the row limit before validating individual posting amounts', async () => {
  const [sale] = fixture.transactions;
  const transactions = Array(1000).fill(sale);
  transactions[0] = { ...sale, transactionAmount: '1.23' };
  const { targetAdapter, ctx, requests } = load({ activity: { ...fixture, transactions } });
  const [account] = await targetAdapter.listAccounts(ctx);
  assert.deepEqual({ ...await targetAdapter.fetchDownload(ctx, account, from, to) }, { reason: 'capped-activity' });
  assert.equal(requests.filter(spec => spec.path === activityPath).length, 1);
});

test('ignores unused activity metadata when validating posting amounts', async () => {
  const { targetAdapter, ctx } = load({ activity: { ...fixture, pagination: { transactionAmount: null } } });
  const [account] = await targetAdapter.listAccounts(ctx);
  const response = await targetAdapter.fetchDownload(ctx, account, from, to);
  assert.equal(fitIds(await response.text()).length, fixture.transactions.length);
});

test('a clean empty response produces no downloadable file', async () => {
  const { targetAdapter, ctx } = load({ activity: { ...fixture, transactions: [] } });
  const [account] = await targetAdapter.listAccounts(ctx);
  const qfx = await (await targetAdapter.fetchDownload(ctx, account, from, to)).text();
  assert.deepEqual({ ...targetAdapter.validateResponse(qfx, account, from, to) },
    { ok: false, reason: 'no-transactions' });
});
