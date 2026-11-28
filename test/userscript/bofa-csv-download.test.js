import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const generated = readFileSync(new URL('../../userscripts/bofa-csv-download.user.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('fixtures/bofa-statements.html', import.meta.url), 'utf8');
const fixture = name => readFileSync(new URL(`../fixtures/bofa-${name}-synthetic.csv`, import.meta.url), 'utf8');
const origin = 'https://secure.bankofamerica.com';
const deposit = { family: 'deposit', id: 'fake-deposit-token', last4: '0003' };
const card = { family: 'card', id: 'fake-card-token', last4: '0004' };
const from = '2026-01-02';
const to = '2026-01-06';
const cardHeader = 'Posted Date,Reference Number,Payee,Address,Amount';
const cardResponse = (body, filename = 'January2026_0004.csv') =>
  new Response(body, { headers: { 'Content-Disposition': `attachment;filename="${filename}"` } });
const isDetails = spec => new URL(spec.path, origin).pathname === '/myaccounts/brain/redirect.go';

function load(globals = {}) {
  const module = { exports: {} };
  runInNewContext(generated, { module, URL, URLSearchParams, Response, AbortSignal, TextDecoder, TextEncoder, crypto: webcrypto, ...globals });
  return module.exports;
}

function parseHtml(text) {
  return { querySelectorAll(selector) {
    assert.equal(selector, '#select_transaction > option');
    return [...text.matchAll(/<option\b([^>]*)>/g)].map(([, attributes]) => ({
      getAttribute: name => new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1] ?? null,
    }));
  } };
}

function completed(date, payee, amount, balance) {
  return {
    status: { value: 'Completed' },
    formattedPostedDate: date,
    preferredDescription: payee,
    amount: { amount },
    actualRunningBalanceAmount: { amount: balance },
    accountIdentifier: { adxid: deposit.id },
  };
}

function activity(transactions, { next = null, day = '1', adx = deposit.id } = {}) {
  return {
    pagingRules: { pagingNextPageItemToken: next },
    payload: { depositActivity: {
      summary: { account: { identifier: { adx, formattedAccountNumber: 'xxxx0003' } } },
      transactionList: { transactions },
      formattedAttributes: { activityDate: { month: '01', day, year: '2026' } },
    } },
  };
}

test('mounts only on the signed-in BofA overview with no privileged userscript access', () => {
  const { bofaAdapter } = load();
  assert.deepEqual(generated.match(/^\/\/ @match\s+(.+)$/gm), [
    `// @match        ${origin}/accounts-home/`, `// @match        ${origin}/accounts-home/?*`,
  ]);
  assert.match(generated, /^\/\/ @grant\s+none$/m);
  assert.match(generated, /^\/\/ @noframes$/m);
  assert.doesNotMatch(generated, /^\/\/ @connect\b/m);
  assert.deepEqual(Array.from(bofaAdapter.origins), [origin]);
  assert.equal(bofaAdapter.isReadyPage(new URL(`${origin}/accounts-home/`)), true);
  assert.equal(bofaAdapter.isReadyPage(new URL(`${origin}/accounts-home/?request_locale=en-us`)), true);
  assert.equal(bofaAdapter.isReadyPage(new URL(`${origin}/accounts-home/other`)), false);
  assert.equal(bofaAdapter.isReadyPage(new URL(`${origin}/myaccounts/details/card/account-details.go`)), false);
});

test('looks up deposit and card accounts and shows only masked family labels', async () => {
  const { bofaAdapter, readAccounts } = load();
  const productCategories = [
    { categoryType: 'Banking', accounts: [{ name: 'Imaginary private title 0003', adx: deposit.id }] },
    { categoryType: 'Credit Cards', accounts: [{ name: 'Imaginary private nickname 0004 ', adx: card.id }] },
    { categoryType: 'Other', accounts: [{ name: 'Imaginary unsupported 0005', adx: 'fake-other' }] },
  ];
  const payload = { 'decorate-accounts-overview': { 'global-navigation': { productCategories } } };
  const accounts = await bofaAdapter.listAccounts({ async request(spec) {
    assert.equal(spec.path, '/ogateway/ps-dashboard/online/decorate-accounts-overview/v1?request_locale=en-us');
    assert.equal(spec.method, 'POST');
    assert.equal(spec.headers['X-Requested-With'], 'XMLHttpRequest');
    assert.equal(spec.body, undefined);
    return Response.json(payload);
  } });
  const keyFor = id => createHash('sha256').update(`bgfin.bofa.v1.${id}`).digest('hex');
  assert.deepEqual(Array.from(accounts, row => ({ ...row })), [
    { ...deposit, label: 'Deposit account …0003', key: keyFor(deposit.id) },
    { ...card, label: 'Credit card …0004', key: keyFor(card.id) },
  ]);
  assert.throws(() => readAccounts({ error: 'Imaginary session' }), /unfamiliar shape/);
  productCategories[0].accounts.push({ name: 'Imaginary other deposit 0003', adx: 'fake-second-deposit' });
  assert.throws(() => readAccounts(payload), /same masked label/);
  productCategories[0].accounts.pop();
  productCategories[1].accounts.push({ name: 'Imaginary conflict 0006', adx: deposit.id });
  assert.throws(() => readAccounts(payload), /conflicting account details/);
});

test('formats only completed deposit postings from the observed activity request as valid CSV', async () => {
  const { bofaAdapter } = load();
  const payload = activity([
    completed('01/07/2026', 'Imaginary outside selection', 5, 10),
    { status: { value: 'Pending' }, preferredDescription: 'Imaginary in progress' },
    completed('01/03/2026', 'Imaginary moon, "supply"\nannex', -2.50, 5.00),
    completed('01/02/2026', 'Imaginary cash', '1,000.50', '7.50'),
    completed('01/01/2026', 'Imaginary earlier posting', 1, 2),
  ]);
  const response = await bofaAdapter.fetchDownload({ async request(spec) {
    assert.equal(spec.path, '/ogateway/addapi/v1/activity');
    assert.equal(spec.method, 'POST');
    assert.equal(spec.headers['x-boa-flow'], 'SPA');
    assert.deepEqual(JSON.parse(spec.body), {
      payload: { accountToken: deposit.id }, pagingRules: { pagingRequestedItemCount: 50 },
    });
    return Response.json(JSON.stringify(payload));
  } }, deposit, from, to);
  const csv = await response.text();
  assert.match(csv, /"01\/03\/2026","Imaginary moon, ""supply""\nannex","-2.5","5"/);
  assert.match(csv, /"01\/02\/2026","Imaginary cash","1,000.50","7.50"/);
  assert.doesNotMatch(csv, /outside selection|in progress|earlier posting|fake-deposit-token|fake-continuation/);
  assert.deepEqual({ ...bofaAdapter.validateResponse(csv, deposit, from, to) }, { ok: true });
});

test('refuses uncovered, paginated and conflicting deposit activity', async () => {
  const { bofaAdapter } = load();
  const recent = completed('01/03/2026', 'Imaginary recent', 2, 3);
  const older = completed('01/01/2026', 'Imaginary older', 2, 3);
  const fetchActivity = payload => bofaAdapter.fetchDownload({ request: async () => Response.json(payload) }, deposit, from, to);
  assert.equal(await fetchActivity(activity([recent], { day: '3' })), null);
  assert.equal(await fetchActivity(activity([recent], { next: 'fake-page' })), null);
  assert.equal(await fetchActivity(activity([recent, older], { next: 'fake-page' })), null);
  await assert.rejects(fetchActivity({ ...activity([recent]), pagingRules: { unknownToken: 'fake-page' } }), /unfamiliar paging state/);
  await assert.rejects(fetchActivity(activity([], { adx: 'fake-unrelated' })), /unfamiliar shape or account/);
  await assert.rejects(fetchActivity(activity([{ ...recent, accountIdentifier: { adxid: 'fake-other' } }])), /account could not be verified/);
  await assert.rejects(fetchActivity(activity([{ ...recent, accountIdentifier: undefined }])), /account could not be verified/);
  await assert.rejects(fetchActivity(activity([{}])), /status is missing/);
  const response = await fetchActivity(activity([{ status: { value: 'Processing' } }]));
  assert.deepEqual({ ...bofaAdapter.validateResponse(await response.text(), deposit, from, to) }, { ok: false, reason: 'no-transactions' });
});

test('reads fresh card period IDs, combines adjacent statements and filters the inclusive dates', async () => {
  const { bofaAdapter } = load();
  const requested = [];
  const context = { parseHtml, async request(spec) {
    const url = new URL(spec.path, origin);
    assert.equal(url.origin, origin);
    assert.equal(url.searchParams.get('adx'), card.id);
    assert.equal(spec.method, 'GET');
    if (url.pathname === '/myaccounts/brain/redirect.go') {
      assert.equal(spec.allowSameOriginRedirect, undefined);
      assert.equal(url.searchParams.get('target'), 'acctDetails');
      return new Response(html);
    }
    assert.equal(url.pathname, '/myaccounts/details/card/download-transactions.go');
    assert.equal(spec.allowSameOriginRedirect, undefined);
    assert.equal(url.searchParams.get('target'), 'downloadStmtFromDateList');
    assert.equal(url.searchParams.get('formatType'), 'csv');
    assert.equal(url.searchParams.has('from'), false);
    const id = url.searchParams.get('stx');
    requested.push(id);
    if (id === 'fake-close-jan') return cardResponse(fixture('card'));
    return cardResponse('Posted Date,Reference Number,Address,Payee,Amount\n' +
      '01/03/2026,000000000000002,,Imaginary payment,+20.0\n' +
      '01/03/2026,000000000000003,Imaginary address,Imaginary later on close day,1.23\n' +
      '01/07/2026,000000000000004,,Imaginary after range,0.01', 'Current_0004.csv');
  } };
  const response = await bofaAdapter.fetchDownload(context, card, from, to);
  const csv = await response.text();
  assert.deepEqual(requested, ['fake-close-jan', 'fake-current']);
  assert.match(csv, /Imaginary Moon/);
  assert.equal([...csv.matchAll(/000000000000002/g)].length, 1);
  assert.match(csv, /"Imaginary later on close day","Imaginary address"/);
  assert.doesNotMatch(csv, /after range|fake-current|fake-card-token/);
  assert.deepEqual({ ...bofaAdapter.validateResponse(csv, card, from, to) }, { ok: true });
  assert.equal(bofaAdapter.filename(card, from, to), 'BofA0004_Activity_2026-01-02_2026-01-06.csv');
  assert.equal(await bofaAdapter.fetchDownload(context, card, '2025-11-03', to), null);
  assert.throws(() => bofaAdapter.buildDownloadRequest(card, from, to), /Invalid BofA/);
});

test('rejects card responses from another account or month and validates dates before filtering', async () => {
  const { bofaAdapter } = load();
  const fetchCard = response => bofaAdapter.fetchDownload({
    parseHtml, request: async spec => isDetails(spec) ? new Response(html) : response,
  }, card, from, '2026-01-02');
  for (const response of [
    new Response(fixture('card')), cardResponse(fixture('card'), 'January2026_0005.csv'),
    cardResponse(fixture('card'), 'December2025_0004.csv'),
  ]) await assert.rejects(fetchCard(response), /unexpected account or period/);
  await assert.rejects(fetchCard(cardResponse(`${fixture('card')}01/07/2026,000000000000004,Imaginary wrong period,,1`)),
    /posting outside its statement period/);
});

test('rejects a historical attachment for current activity or conflicting cross-period references', async () => {
  const { bofaAdapter } = load();
  const fetchCard = current => bofaAdapter.fetchDownload({ parseHtml, async request(spec) {
    if (isDetails(spec)) return new Response(html);
    if (new URL(spec.path, origin).searchParams.get('stx') === 'fake-close-jan') return cardResponse(fixture('card'));
    return current;
  } }, card, from, to);
  await assert.rejects(fetchCard(cardResponse(cardHeader)), /unexpected account or period/);
  const conflict = `${cardHeader}\n01/03/2026,000000000000002,Imaginary payment,,21.00`;
  await assert.rejects(fetchCard(cardResponse(conflict, 'Current_0004.csv')), /disagree on a reference number/);
});

test('declines a card period if two closes share the same attachment month', async () => {
  const { bofaAdapter } = load();
  const ambiguous = html.replace('</select>', '<option value="fake-january-25" name="transaction_period_date_01_25_2026"></option></select>');
  const response = await bofaAdapter.fetchDownload({ parseHtml, async request(spec) {
    assert.ok(isDetails(spec));
    return new Response(ambiguous);
  } }, card, '2026-01-03', '2026-01-03');
  assert.equal(response, null);
});

test('declines selected card coverage across a missing statement month', async () => {
  const { bofaAdapter } = load();
  const withGap = html.replace(/<option[^>]*name="transaction_period_date_12_03_2025"[^>]*>[^]*?<\/option>/, '');
  const response = await bofaAdapter.fetchDownload({ parseHtml, async request(spec) {
    assert.ok(isDetails(spec));
    return new Response(withGap);
  } }, card, '2025-12-01', '2026-01-02');
  assert.equal(response, null);
});

test('rejects invalid response bytes, payloads, family and dates, and recognizes a clean empty export', async () => {
  const { bofaAdapter } = load();
  const inspect = (csv, account = card) => ({ ...bofaAdapter.validateResponse(csv, account, from, to) });
  assert.deepEqual(inspect('\uFEFF' + fixture('deposit').replaceAll('\n', '\r\n'), deposit), { ok: true });
  assert.deepEqual(inspect(`${cardHeader}\r\n`), { ok: false, reason: 'no-transactions' });
  for (const body of [
    '', '<html>Imaginary login</html>', '{"error":"Imaginary expired session"}', fixture('deposit'),
    `${fixture('card')}01/07/2026,000000000000019,Imaginary outside range,,1`,
    `${cardHeader}\n01/03/2026,,Imaginary missing reference,,2`,
    `${cardHeader}\n01/03/2026,000000000000001,Imaginary invalid amount,,2.001`,
  ]) assert.deepEqual(inspect(body), { ok: false, reason: 'not-csv' });
  await assert.rejects(bofaAdapter.decodeResponse(new Blob([Uint8Array.of(0xff)])));
  await assert.rejects(bofaAdapter.fetchDownload({ request: async () => new Response('<html>Imaginary login</html>') }, deposit, from, to),
    /did not return valid JSON/);
  await assert.rejects(bofaAdapter.fetchDownload({ parseHtml, request: async spec =>
    isDetails(spec) ? new Response(html) : cardResponse('<html>Imaginary login</html>') }, card, from, to),
  /Unrecognized BofA CSV headers/);
});
