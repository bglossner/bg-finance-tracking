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

function completed(date, payee, amount, balance, transactionToken) {
  return {
    status: { value: 'Completed' },
    formattedPostedDate: date,
    preferredDescription: payee,
    amount: { amount },
    actualRunningBalanceAmount: { amount: balance },
    accountIdentifier: { adxid: deposit.id },
    transactionToken,
  };
}

const accountSummary = (adx = deposit.id, last4 = deposit.last4) => ({
  summary: { account: { identifier: { adx, formattedAccountNumber: `xxxx${last4}` } } },
});

function activity(transactions, { next = null, activityDate } = {}) {
  return {
    pagingRules: { pagingNextPageItemToken: next },
    payload: { depositActivity: {
      ...accountSummary(),
      transactionList: { transactions },
      formattedAttributes: { activityDate },
    } },
  };
}

function extendedActivity(transactions, { next = null, depositActivity } = {}) {
  return {
    pagingRules: { pagingNextPageItemToken: next },
    payload: { extendedTransactions: { transactions }, depositActivity },
  };
}

function depositPages(pages) {
  const requests = [];
  return { requests, async request(spec) {
    const index = requests.length;
    assert.ok(index < pages.length, 'requested beyond the supplied pages');
    assert.equal(spec.path, '/ogateway/addapi/v1/activity');
    assert.equal(spec.method, 'POST');
    assert.equal(spec.allowSameOriginRedirect, undefined);
    assert.deepEqual({ ...spec.headers }, { Accept: 'application/json', 'Content-Type': 'application/json; charset=UTF-8',
      'request-locale': 'en-us', 'x-boa-flow': 'SPA' });
    const pagingRules = { pagingRequestedItemCount: 50 };
    if (index) pagingRules.pagingStartingItemToken = pages[index - 1].pagingRules.pagingNextPageItemToken;
    assert.deepEqual(JSON.parse(spec.body), { payload: { accountToken: deposit.id }, pagingRules });
    requests.push(spec);
    return Response.json(pages[index]);
  } };
}

test('mounts only on the signed-in BofA overview with no privileged userscript access', () => {
  const { bofaAdapter } = load();
  assert.deepEqual(generated.match(/^\/\/ @match\s+(.+)$/gm), [
    `// @match        ${origin}/accounts-home/`, `// @match        ${origin}/accounts-home/?*`,
  ]);
  assert.match(generated, /^\/\/ @grant\s+none$/m);
  assert.match(generated, /^\/\/ @version\s+1\.1\.5$/m);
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

test('refuses uncovered and conflicting deposit activity', async () => {
  const { bofaAdapter } = load();
  const recent = completed('01/03/2026', 'Imaginary recent', 2, 3);
  const fetchActivity = payload => bofaAdapter.fetchDownload({ request: async () => Response.json(payload) }, deposit, from, to);
  assert.equal(await fetchActivity(activity([recent])), null);
  assert.deepEqual({ ...await fetchActivity({ ...activity([recent]), pagingRules: { unknownToken: 'fake-page' } }) }, { reason: 'invalid-activity' });
  const wrongAccount = activity([]);
  Object.assign(wrongAccount.payload.depositActivity, accountSummary('fake-unrelated'));
  assert.deepEqual({ ...await fetchActivity(wrongAccount) }, { reason: 'wrong-account' });
  assert.deepEqual({ ...await fetchActivity(activity([{ ...recent, accountIdentifier: { adxid: 'fake-other' } }])) }, { reason: 'wrong-account' });
  assert.deepEqual({ ...await fetchActivity(activity([{ ...recent, accountIdentifier: undefined }])) }, { reason: 'wrong-account' });
  assert.deepEqual({ ...await fetchActivity(activity([{}])) }, { reason: 'invalid-activity' });
  assert.equal(await fetchActivity(activity([{ status: { value: 'Processing' }, formattedPostedDate: '01/01/2026' }])), null);
  const response = await fetchActivity(activity([completed('01/01/2026', 'Imaginary earlier posting', 1, 2)]));
  assert.deepEqual({ ...bofaAdapter.validateResponse(await response.text(), deposit, from, to) }, { ok: false, reason: 'no-transactions' });
});

test('follows two or three pages and preserves posting order on the split start day', async () => {
  const { bofaAdapter } = load();
  const repeated = completed('01/02/2026', 'Imaginary first start-day posting', '1.00', 10, 'fake-transaction-edge');
  const first = activity([
    completed('01/07/2026', 'Imaginary outside end', 1, 11, 'fake-transaction-after'),
    completed('01/04/2026', 'Imaginary newer posting', 2, 10),
    repeated,
  ], { next: 'fake-cursor-two' });
  const pending = { status: { value: 'Pending' }, preferredDescription: 'Imaginary in progress', transactionToken: 'fake-pending' };
  first.payload.depositActivity.transactionList.transactions.splice(1, 0, pending);
  const additional = completed('01/02/2026', 'Imaginary second start-day posting', 3, 9);
  const sameDayTwin = completed('01/02/2026', 'Imaginary second start-day posting', 3, 6);
  const duplicate = { ...repeated, amount: { amount: '+1.0' }, preferredDescription: ` ${repeated.preferredDescription} ` };
  const duplicatePending = { transactionToken: pending.transactionToken, status: pending.status,
    preferredDescription: pending.preferredDescription, accountIdentifier: { adxid: deposit.id } };
  const older = completed('01/01/2026', 'Imaginary earlier posting', 2, 3);
  for (const pages of [
    [first, extendedActivity([duplicate, duplicatePending, additional, sameDayTwin, older])],
    [first, extendedActivity([duplicate, duplicatePending, additional], { next: 'fake-cursor-three' }),
      extendedActivity([sameDayTwin, older], { next: '', depositActivity: accountSummary() })],
  ]) {
    const context = depositPages(pages);
    const response = await bofaAdapter.fetchDownload(context, deposit, from, to);
    const csv = await response.text();
    assert.equal(context.requests.length, pages.length);
    assert.deepEqual(csv.trim().split('\r\n').slice(1).map(line => line.split(',')[1]), [
      '"Imaginary newer posting"', '"Imaginary first start-day posting"',
      '"Imaginary second start-day posting"', '"Imaginary second start-day posting"',
    ]);
    assert.match(csv, /"1\.00","10"/);
    assert.doesNotMatch(csv, /outside end|in progress|earlier posting|fake-(?:transaction|cursor|deposit)/);
    assert.deepEqual({ ...bofaAdapter.validateResponse(csv, deposit, from, to) }, { ok: true });
  }
});

test('stops after crossing the start day and declines dates out of order within or across pages', async () => {
  const { bofaAdapter } = load();
  const newer = completed('01/03/2026', 'Imaginary newer', 1, 3);
  const older = completed('01/01/2026', 'Imaginary older', 1, 2);
  const last = completed('01/02/2026', 'Imaginary in-range from the last page', 1, 3);
  const early = depositPages([
    activity([newer], { next: 'fake-cursor-two' }),
    extendedActivity([older], { next: 'fake-cursor-unread' }),
  ]);
  assert.match(await (await bofaAdapter.fetchDownload(early, deposit, from, to)).text(), /Imaginary newer/);
  assert.equal(early.requests.length, 2);
  for (const pages of [
    [activity([older, newer], { next: 'fake-cursor-two' })],
    [activity([last], { next: 'fake-cursor-two' }), extendedActivity([newer, older])],
    [activity([{ ...newer, transactionToken: 'fake-seen' }, last], { next: 'fake-cursor-two' }),
      extendedActivity([{ ...newer, transactionToken: 'fake-seen' }, older])],
  ]) {
    const unordered = depositPages(pages);
    assert.deepEqual({ ...await bofaAdapter.fetchDownload(unordered, deposit, from, to) }, { reason: 'activity-order' });
    assert.equal(unordered.requests.length, pages.length);
  }
});

test('declines when exhausted pages cannot reach the start or when page tokens repeat', async () => {
  const { bofaAdapter } = load();
  const newer = completed('01/05/2026', 'Imaginary first page', 1, 4);
  const older = completed('01/03/2026', 'Imaginary second page', 1, 3);
  const first = activity([newer], { next: 'fake-cursor-two' });
  for (const transactions of [[older], [completed('01/02/2026', 'Imaginary start-day posting', 1, 2)], []]) {
    const uncovered = depositPages([first, extendedActivity(transactions)]);
    assert.equal(await bofaAdapter.fetchDownload(uncovered, deposit, from, to), null);
    assert.equal(uncovered.requests.length, 2);
  }
  const loop = depositPages([
    first, extendedActivity([older], { next: 'fake-cursor-three' }),
    extendedActivity([completed('01/01/2026', 'Imaginary earlier page', 1, 2)], { next: 'fake-cursor-two' }),
  ]);
  assert.deepEqual({ ...await bofaAdapter.fetchDownload(loop, deposit, from, to) }, { reason: 'pagination-loop' });
  assert.equal(loop.requests.length, 3);
});

test('ignores misleading activityDate values for both covered and exhausted ranges', async () => {
  const { bofaAdapter } = load();
  const newer = completed('01/03/2026', 'Imaginary posting in range', 1, 4);
  const full = depositPages([
    activity([newer], { activityDate: { month: '01', day: '07', year: '2026' }, next: 'fake-cursor-two' }),
    extendedActivity([completed('01/01/2026', 'Imaginary earlier posting', 1, 3)], {
      depositActivity: { formattedAttributes: { activityDate: ['not-a-date'] } },
    }),
  ]);
  const csv = await (await bofaAdapter.fetchDownload(full, deposit, from, to)).text();
  assert.match(csv, /Imaginary posting in range/);
  assert.doesNotMatch(csv, /Imaginary earlier posting/);
  const exhausted = depositPages([activity([newer], { activityDate: { month: '01', day: '01', year: '1900' } })]);
  assert.equal(await bofaAdapter.fetchDownload(exhausted, deposit, from, to), null);
});

test('uses at most 40 pages and accepts coverage established on page 40', async () => {
  const { bofaAdapter } = load();
  const recent = index => [
    completed('01/03/2026', 'Imaginary recent posting', 1, 3, `fake-transaction-${index}`),
  ];
  const pages = [activity(recent(0), { next: 'fake-cursor-2' }), ...Array.from({ length: 39 }, (_, i) =>
    extendedActivity(recent(i + 1), { next: `fake-cursor-${i + 3}` }))];
  const bounded = depositPages(pages);
  assert.deepEqual({ ...await bofaAdapter.fetchDownload(bounded, deposit, from, to) }, { reason: 'pagination-limit' });
  assert.equal(bounded.requests.length, 40);
  pages[39].pagingRules = {};
  const exhausted = depositPages(pages);
  assert.equal(await bofaAdapter.fetchDownload(exhausted, deposit, from, to), null);
  assert.equal(exhausted.requests.length, 40);
  pages[39] = extendedActivity([
    completed('01/02/2026', 'Imaginary start-day posting', 1, 2), completed('01/01/2026', 'Imaginary earlier posting', 1, 1),
  ], { next: 'fake-cursor-unread' });
  const complete = depositPages(pages);
  const csv = await (await bofaAdapter.fetchDownload(complete, deposit, from, to)).text();
  assert.match(csv, /Imaginary start-day posting/);
  assert.equal(complete.requests.length, 40);
});

test('merges both ordered deposit lists on initial and continuation pages', async () => {
  const { bofaAdapter } = load();
  const first = activity([completed('01/06/2026', 'Imaginary first posting', 1, 6)], { next: 'fake-next' });
  first.payload.extendedTransactions = { transactions: [completed('01/05/2026', 'Imaginary second posting', 1, 5)] };
  const later = extendedActivity([completed('01/01/2026', 'Imaginary older posting', 1, 1)], {
    depositActivity: activity([completed('01/03/2026', 'Imaginary third posting', 1, 3)]).payload.depositActivity,
  });
  const csv = await (await bofaAdapter.fetchDownload(depositPages([first, later]), deposit, from, to)).text();
  assert.match(csv, /Imaginary first posting[^]*Imaginary second posting[^]*Imaginary third posting/);
  assert.doesNotMatch(csv, /Imaginary older posting/);

  first.payload.extendedTransactions.transactions.push(completed('01/06/2026', 'Imaginary misordered posting', 1, 5));
  assert.deepEqual({ ...await bofaAdapter.fetchDownload(depositPages([first]), deposit, from, to) },
    { reason: 'activity-order' });
});

test('treats empty paging as terminal and still requires an older posting for coverage', async () => {
  const { bofaAdapter } = load();
  const page = activity([completed('01/03/2026', 'Imaginary posting', 1, 2)]);
  page.pagingRules = {};
  assert.equal(await bofaAdapter.fetchDownload(depositPages([page]), deposit, from, to), null);
  page.payload.depositActivity.transactionList.transactions.push(completed('01/01/2026', 'Imaginary older posting', 1, 1));
  const context = depositPages([page]);
  assert.match(await (await bofaAdapter.fetchDownload(context, deposit, from, to)).text(), /Imaginary posting/);
  assert.equal(context.requests.length, 1);
});

test('overlap does not add a third copy of two identical blank-token postings', async () => {
  const { bofaAdapter } = load();
  const known = completed('01/03/2026', 'Imaginary tokened posting', 1, 3, 'fake-known');
  const blank = completed('01/03/2026', 'Imaginary blank-token posting', 1, 3);
  const page = activity([known, blank, blank, completed('01/01/2026', 'Imaginary older posting', 1, 1)]);
  page.payload.extendedTransactions = { transactions: [known, { ...blank, amount: { amount: '1.00' } }] };
  const csv = await (await bofaAdapter.fetchDownload(depositPages([page]), deposit, from, to)).text();
  assert.equal(csv.match(/Imaginary tokened posting/g)?.length, 1);
  assert.equal(csv.match(/Imaginary blank-token posting/g)?.length, 2);
});

test('matches a tokenless copy without collapsing distinct tokens', async () => {
  const { bofaAdapter } = load();
  const blank = completed('01/03/2026', 'Imaginary matching posting', 1, 3);
  const one = { ...blank, transactionToken: 'fake-known-one' };
  const two = { ...blank, transactionToken: 'fake-known-two' };
  const older = completed('01/01/2026', 'Imaginary older posting', 1, 1);
  for (const [listed, extended, count] of [[[blank], [one], 1], [[one], [blank], 1], [[one], [two], 2]]) {
    const page = activity([...listed, older]);
    page.payload.extendedTransactions = { transactions: extended };
    const csv = await (await bofaAdapter.fetchDownload(depositPages([page]), deposit, from, to)).text();
    assert.equal(csv.match(/Imaginary matching posting/g)?.length, count);
  }
});

test('retains the installed extended-first order for disjoint same-day lists', async () => {
  const { bofaAdapter } = load();
  const newest = completed('01/03/2026', 'Imaginary newest posting', 10, 30, 'fake-newest');
  const middle = completed('01/03/2026', 'Imaginary middle posting', 10, 20, 'fake-middle');
  const oldest = completed('01/03/2026', 'Imaginary oldest posting', 10, 10, 'fake-oldest');
  const earlier = completed('01/01/2026', 'Imaginary earlier posting', 1, 1);
  const page = activity([middle, oldest, earlier]);
  page.payload.extendedTransactions = { transactions: [newest] };
  const csv = await (await bofaAdapter.fetchDownload(depositPages([page]), deposit, from, to)).text();
  assert.match(csv, /Imaginary newest posting[^]*Imaginary middle posting[^]*Imaginary oldest posting/);
});

test('refuses competing tokenless copies across a shared posting', async () => {
  const { bofaAdapter } = load();
  const twin = completed('01/03/2026', 'Imaginary repeated posting', 10, 100);
  const shared = completed('01/03/2026', 'Imaginary shared debit', -10, 90, 'fake-shared');
  const older = completed('01/01/2026', 'Imaginary older posting', 1, 90);
  const page = activity([twin, twin, shared, older]);
  page.payload.extendedTransactions = { transactions: [shared, twin] };
  assert.deepEqual({ ...await bofaAdapter.fetchDownload(depositPages([page]), deposit, from, to) },
    { reason: 'transaction-conflict' });
});

test('does not drop a tokenless occurrence when a previous-page token might match', async () => {
  const { bofaAdapter } = load();
  const credit = completed('01/03/2026', 'Imaginary repeated credit', 10, 100, 'fake-credit');
  const debit = completed('01/03/2026', 'Imaginary repeated debit', -10, 90, 'fake-debit');
  const earlier = completed('01/01/2026', 'Imaginary earlier posting', 1, 90);
  const first = activity([credit, debit], { next: 'fake-next-page' });
  const later = extendedActivity([credit], {
    depositActivity: activity([debit, { ...credit, transactionToken: undefined }, earlier]).payload.depositActivity,
  });
  const result = await bofaAdapter.fetchDownload(depositPages([first, later]), deposit, from, to);
  if (result instanceof Response) {
    assert.equal((await result.text()).match(/Imaginary repeated credit/g)?.length, 2);
  } else {
    assert.deepEqual({ ...result }, { reason: 'transaction-conflict' });
  }
});

test('refuses partial tokenless overlap without enough ordering evidence', async () => {
  const { bofaAdapter } = load();
  const shared = completed('01/03/2026', 'Imaginary possible overlap', 1, 3);
  const page = activity([shared, completed('01/03/2026', 'Imaginary listed posting', 1, 2),
    completed('01/01/2026', 'Imaginary older posting', 1, 1)]);
  page.payload.extendedTransactions = { transactions: [shared, completed('01/03/2026', 'Imaginary extended posting', 1, 2)] };
  assert.deepEqual({ ...await bofaAdapter.fetchDownload(depositPages([page]), deposit, from, to) },
    { reason: 'transaction-conflict' });
});

test('rejects a mismatched account, conflicting transaction or malformed later page', async () => {
  const { bofaAdapter } = load();
  const transaction = completed('01/03/2026', 'Imaginary posting', 1, 3, 'fake-transaction-one');
  const first = activity([transaction], { next: 'fake-cursor-two' });
  for (const [later, reason] of [
    [extendedActivity([], { depositActivity: accountSummary('fake-other-account') }), 'wrong-account'],
    [extendedActivity([transaction], { depositActivity: accountSummary(deposit.id, '0004') }), 'wrong-account'],
    [extendedActivity([{ ...transaction, accountIdentifier: { adxid: 'fake-other-account' } }]), 'wrong-account'],
    [extendedActivity([{ ...transaction, accountIdentifier: undefined }]), 'wrong-account'],
    [extendedActivity([{ status: { value: 'Pending' } }]), 'wrong-account'],
    [extendedActivity([{ ...transaction, amount: { amount: 2 } }]), 'transaction-conflict'],
    [extendedActivity([{ ...transaction, transactionToken: 'fake invalid token' }]), 'invalid-activity'],
    [extendedActivity([], { next: 'fake invalid cursor' }), 'invalid-activity'],
    [{ ...extendedActivity([]), pagingRules: { unknownToken: 'fake-cursor' } }, 'invalid-activity'],
    [{ ...extendedActivity([]), pagingRules: null }, 'invalid-activity'],
    [extendedActivity({ transaction }), 'invalid-activity'],
    [{ ...extendedActivity([]), payload: {}, pagingRules: { pagingNextPageItemToken: 'fake-extra' } }, 'invalid-activity'],
    [extendedActivity([{ ...transaction, formattedPostedDate: '02/30/2026' }]), 'invalid-activity'],
  ]) {
    const context = depositPages([first, later]);
    assert.deepEqual({ ...await bofaAdapter.fetchDownload(context, deposit, from, to) }, { reason });
    assert.equal(context.requests.length, 2);
  }
});

test('keeps later-page transport errors eligible for retry', async () => {
  const { bofaAdapter } = load();
  let requests = 0;
  const context = { async request() {
    if (++requests === 1) return Response.json(activity([], { next: 'fake-cursor-two' }));
    return new Response(new ReadableStream({ start(controller) { controller.error(new Error('Synthetic stream failure')); } }));
  } };
  await assert.rejects(bofaAdapter.fetchDownload(context, deposit, from, to), /Synthetic stream failure/);
  assert.equal(requests, 2);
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
    cardResponse(fixture('card'), '_0005.csv'),
    cardResponse(fixture('card'), 'December2025_0004.csv'),
  ]) await assert.rejects(fetchCard(response), /unexpected account or period/);
  for (const filename of ['January2026_0004.csv', '_0004.csv']) {
    await assert.rejects(fetchCard(cardResponse(`${fixture('card')}01/07/2026,000000000000004,Imaginary wrong period,,1`, filename)),
      /posting outside its statement period/);
  }
});

test('accepts query-string tokens and keeps blank reference occurrences when merging periods', async () => {
  const { bofaAdapter, readStatementPeriods } = load();
  const picker = html.replace('value="fake-close-jan"', 'value="stx=fake%2Bjan&extra=synthetic"');
  const requested = [];
  const context = { parseHtml, async request(spec) {
    if (isDetails(spec)) return new Response(picker);
    const id = new URL(spec.path, origin).searchParams.get('stx');
    requested.push(id);
    if (id === 'fake+jan') return cardResponse([
      cardHeader, '01/03/2026,   ,Imaginary shared,Venue,-2.50', '01/03/2026,,Imaginary shared,Venue,-2.5',
      '01/03/2026,1,Imaginary shared,Venue,-2.5',
    ].join('\n'), '_0004.csv');
    return cardResponse([
      cardHeader, '1/3/2026,, Imaginary shared , Venue ,(2.50)', '01/03/2026,,Imaginary shared,Venue,-2.50',
      '01/03/2026,,Imaginary shared,Venue,-2.50', '01/03/2026,,Imaginary shared,Other venue,-2.50',
      '01/03/2026,1,Imaginary shared,Venue,-2.5',
    ].join('\n'), 'Current_Transaction_0004.csv');
  } };
  const csv = await (await bofaAdapter.fetchDownload(context, card, from, to)).text();
  assert.deepEqual(requested, ['fake+jan', 'fake-current']);
  assert.deepEqual(csv.trimEnd().split('\r\n').slice(1), [
    '"01/03/2026","   ","Imaginary shared","Venue","-2.50"',
    '"01/03/2026","","Imaginary shared","Venue","-2.5"',
    '"01/03/2026","1","Imaginary shared","Venue","-2.5"',
    '"01/03/2026","","Imaginary shared","Venue","-2.50"',
    '"01/03/2026","","Imaginary shared","Other venue","-2.50"',
  ]);
  assert.deepEqual({ ...bofaAdapter.validateResponse(csv, card, from, to) }, { ok: true });
  assert.throws(() => readStatementPeriods(parseHtml(picker.replace('value="fake-current"', 'value="?stx=fake%2Bjan"'))),
    /statement periods are invalid/);
});

test('rejects a historical attachment for current activity', async () => {
  const { bofaAdapter } = load();
  const fetchCard = current => bofaAdapter.fetchDownload({ parseHtml, async request(spec) {
    if (isDetails(spec)) return new Response(html);
    if (new URL(spec.path, origin).searchParams.get('stx') === 'fake-close-jan') return cardResponse(fixture('card'));
    return current;
  } }, card, from, to);
  await assert.rejects(fetchCard(cardResponse(cardHeader)), /unexpected account or period/);
});

test('merges distinct charges sharing a reference and deduplicates normalized copies across periods', async () => {
  const { bofaAdapter } = load();
  const purchase = '01/03/2026,7,Imaginary purchase,Imaginary venue,-80.00';
  const fee = '01/03/2026,7,Imaginary fee,Imaginary venue,-2.40';
  const purchaseCopy = '1/3/2026,7, Imaginary purchase , Imaginary venue ,(80)';
  for (const closed of [[purchase, fee], [purchase]]) {
    const response = await bofaAdapter.fetchDownload({ parseHtml, async request(spec) {
      if (isDetails(spec)) return new Response(html);
      if (new URL(spec.path, origin).searchParams.get('stx') === 'fake-close-jan')
        return cardResponse([cardHeader, ...closed].join('\n'));
      return cardResponse([cardHeader, purchaseCopy, fee].join('\n'), 'Current_0004.csv');
    } }, card, from, to);
    const csv = await response.text();
    assert.deepEqual(csv.trimEnd().split('\r\n').slice(1), [
      '"01/03/2026","7","Imaginary purchase","Imaginary venue","-80.00"',
      '"01/03/2026","7","Imaginary fee","Imaginary venue","-2.40"',
    ]);
    assert.deepEqual({ ...bofaAdapter.validateResponse(csv, card, from, to) }, { ok: true });
  }
  const identical = [cardHeader, purchase, purchaseCopy].join('\n');
  assert.deepEqual({ ...bofaAdapter.validateResponse(identical, card, from, to) }, { ok: false, reason: 'not-csv' });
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
  assert.deepEqual(inspect(`${cardHeader}\n01/03/2026,   ,Imaginary blank reference,,2`), { ok: true });
  for (const body of [
    '', '<html>Imaginary login</html>', '{"error":"Imaginary expired session"}', fixture('deposit'),
    `${fixture('card')}01/07/2026,000000000000019,Imaginary outside range,,1`,
    `${cardHeader}\n01/03/2026,000,Imaginary invalid reference,,2`,
    `${cardHeader}\n01/03/2026,000000000000001,Imaginary invalid amount,,2.001`,
  ]) assert.deepEqual(inspect(body), { ok: false, reason: 'not-csv' });
  await assert.rejects(bofaAdapter.decodeResponse(new Blob([Uint8Array.of(0xff)])));
  assert.deepEqual({ ...await bofaAdapter.fetchDownload({ request: async () => new Response('<html>Imaginary login</html>') }, deposit, from, to) },
    { reason: 'invalid-activity' });
  await assert.rejects(bofaAdapter.fetchDownload({ parseHtml, request: async spec =>
    isDetails(spec) ? new Response(html) : cardResponse('<html>Imaginary login</html>') }, card, from, to),
  /Unrecognized BofA CSV headers/);
});
