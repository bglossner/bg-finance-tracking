import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const generated = readFileSync(new URL('../../userscripts/sofi-csv-download.user.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('fixtures/sofi-accounts.html', import.meta.url), 'utf8');
const csv = readFileSync(new URL('../fixtures/sofi-synthetic.csv', import.meta.url), 'utf8');
const home = 'https://www.sofi.com/my/banking/accounts/';
const from = '2026-01-01';
const to = '2026-01-06';

function load(globals = {}) {
  const module = { exports: {} };
  const context = { module, URL, URLSearchParams, AbortSignal, TextDecoder, TextEncoder, crypto: webcrypto };
  Object.defineProperties(context, Object.getOwnPropertyDescriptors(globals));
  runInNewContext(generated, context);
  return module.exports;
}

test('requests the exact dashboard and reads masked deposit accounts from detached HTML', async () => {
  const { sofiAdapter, parseHtml } = load({
    DOMParser: class {
      parseFromString(text, mimeType) {
        assert.equal(text, html);
        assert.equal(mimeType, 'text/html');
        return { querySelectorAll(selector) {
          assert.equal(selector, 'head script:not([src])');
          return [...text.matchAll(/<script>([^]*?)<\/script>/g)].map(([, textContent]) => ({ textContent }));
        } };
      }
    },
    get document() { assert.fail('Account parsing accessed the live document.'); },
  });
  const accounts = await sofiAdapter.listAccounts({ parseHtml, async request(spec) {
    assert.deepEqual({ ...spec }, { path: '/my/banking/accounts/', method: 'GET', allowSameOriginRedirect: true });
    return new Response(html);
  } });
  assert.deepEqual(Array.from(accounts, entry => ({ ...entry })), [
    { id: 'fake-checking-id', family: 'deposit', last4: '0001', label: 'Checking …0001',
      key: createHash('sha256').update('bgfin.sofi.v1.fake-checking-id').digest('hex') },
    { id: 'fake-savings-id', family: 'deposit', last4: '0002', label: 'Savings …0002',
      key: createHash('sha256').update('bgfin.sofi.v1.fake-savings-id').digest('hex') },
  ]);
});

test('handles malformed, absent and conflicting account state without echoing it', () => {
  const { readAccounts } = load();
  const document = (...texts) => ({ querySelectorAll: () => texts.map(textContent => ({ textContent })) });
  for (const doc of [document(), document('window.APOLLO_STATE = {invalid'),
    document('window.APOLLO_STATE = {}; runSyntheticCode()'), document('window.APOLLO_STATE = null;'),
    document('window.APOLLO_STATE = {};', 'window.APOLLO_STATE = {};')]) {
    assert.throws(() => readAccounts(doc), /^Error: SoFi account data (is unavailable|has an unfamiliar shape)\.$/);
  }
  const accounts = {
    first: { id: 'fake-duplicate', __typename: 'CheckingAccount', accountNumber: 'XXXX0001' },
    second: { id: 'fake-duplicate', __typename: 'SavingsAccount', accountNumber: 'XXXX0002' },
  };
  assert.throws(() => readAccounts(document(`window.APOLLO_STATE = ${JSON.stringify(accounts)};`)), /conflicting account details/);
});

test('uses a fresh cookie in the request header and the observed inclusive query and filename', () => {
  const document = { cookie: 'OTHER=synthetic-decoy; SOFI_CSRF_COOKIE=fake-csrf-v1' };
  const { sofiAdapter } = load({ document });
  const account = { id: 'fake-savings-id', family: 'deposit', last4: '0002' };
  assert.equal(sofiAdapter.getSessionToken(), 'fake-csrf-v1');
  document.cookie = 'SOFI_R_CSRF_TOKEN=fake-csrf-v2==';
  const request = sofiAdapter.buildDownloadRequest(account, from, to, sofiAdapter.getSessionToken());
  const url = new URL(request.path, home);
  assert.equal(request.method, 'GET');
  assert.equal(request.headers.Accept, 'text/csv');
  assert.equal(request.headers['csrf-token'], 'fake-csrf-v2==');
  assert.equal(url.pathname, '/money-transactions-hist-service/api/public/v1/accounts/transactions/export/fake-savings-id');
  assert.deepEqual([...url.searchParams], [['startDate', from], ['endDate', to]]);
  assert.equal(request.allowSameOriginRedirect, undefined);
  assert.equal(sofiAdapter.filename(account, from, to), 'SoFi0002_Activity_2026-01-01_2026-01-06.csv');
  assert.throws(() => sofiAdapter.buildDownloadRequest({ ...account, id: '../fake' }, from, to, 'fake-token'), /Invalid SoFi/);
  assert.throws(() => sofiAdapter.buildDownloadRequest(account, to, from, 'fake-token'), /Invalid SoFi/);
});

test('accepts either exact cookie name and matching values with embedded equals signs', () => {
  const { readCsrfToken } = load();
  for (const cookie of [
    'SOFI_CSRF_COOKIE=synthetic=token==',
    'SOFI_R_CSRF_TOKEN=synthetic=token==',
    'OTHER=decoy; SOFI_CSRF_COOKIE=synthetic=token==; SOFI_R_CSRF_TOKEN=synthetic=token==',
    'SOFI_CSRF_COOKIE=synthetic=token==; SOFI_R_CSRF_TOKEN_OTHER=decoy',
  ]) assert.equal(readCsrfToken(cookie), 'synthetic=token==');
});

test('rejects conflicting cookie values with a fixed message', () => {
  const { readCsrfToken } = load();
  for (const cookie of [
    'SOFI_CSRF_COOKIE=first; SOFI_R_CSRF_TOKEN=second',
    'SOFI_R_CSRF_TOKEN=first; SOFI_CSRF_COOKIE=second',
    'SOFI_CSRF_COOKIE=first; SOFI_CSRF_COOKIE=second',
    'SOFI_CSRF_COOKIE=; SOFI_R_CSRF_TOKEN=second',
    'SOFI_CSRF_COOKIE=first ; SOFI_R_CSRF_TOKEN=first',
  ]) {
    assert.throws(() => readCsrfToken(cookie), /^Error: SoFi supplied conflicting session tokens\.$/);
  }
});

test('rejects missing and malformed cookies', () => {
  const { readCsrfToken } = load();
  for (const cookie of [
    '', 'OTHER=decoy', 'SOFI_CSRF_COOKIE_OTHER=decoy; SOFI_R_CSRF_TOKEN_MORE=decoy',
    'SOFI_R_CSRF_TOKEN', 'SOFI_CSRF_COOKIE=', 'SOFI_R_CSRF_TOKEN=',
    'SOFI_R_CSRF_TOKEN= fake', 'SOFI_R_CSRF_TOKEN=fake spacing', 'SOFI_R_CSRF_TOKEN=fake ',
    'SOFI_CSRF_COOKIE=fake\t', 'SOFI_CSRF_COOKIE=fake\n', 'SOFI_CSRF_COOKIE=faké',
  ]) {
    assert.throws(() => readCsrfToken(cookie), /^Error: SoFi did not supply a session token\.$/);
  }
});

test('validates only complete CSVs and distinguishes a clean empty date range from error pages', () => {
  const { sofiAdapter } = load();
  const verify = text => ({ ...sofiAdapter.validateResponse(text, undefined, from, to) });
  const header = csv.split('\n')[0];
  assert.deepEqual(verify('\uFEFF' + csv.replaceAll('\n', '\r\n')), { ok: true });
  assert.deepEqual(verify('  ' + header.toUpperCase() + '  \r\n'), { ok: false, reason: 'no-transactions' });
  assert.deepEqual(verify(`${header}\n2026-02-01,Imaginary Deposit,TRANSFER,1,1,Posted`), { ok: false, reason: 'no-transactions' });
  for (const body of ['', '<!doctype html><title>Imaginary Sign-in</title>', '{"error":"synthetic"}',
    `${header}\n<html>Imaginary Login</html>`, `${header}\n2026-02-30,Imaginary Deposit,TRANSFER,1,1,Posted`,
    `${header}\n2026-01-03,Imaginary Deposit,TRANSFER,1.001,1,Posted`,
    `${header}\n2026-01-03,Imaginary Pending,TRANSFER,1,,Pending\n2026-02-01,Imaginary Deposit,TRANSFER,1,1,Posted`, `${header}\n2026-01-02,"Imaginary unclosed`, header.replace('Status', 'Other')]) {
    assert.deepEqual(verify(body), { ok: false, reason: 'not-csv' });
  }
});

test('decodes the exact SoFi download as UTF-8 and rejects invalid bytes', async () => {
  const { sofiAdapter } = load();
  assert.equal(await sofiAdapter.decodeResponse(new Blob(['\uFEFF', csv])), csv);
  const invalid = new Blob([csv, Uint8Array.of(0xff)]);
  await assert.rejects(sofiAdapter.decodeResponse(invalid), { name: 'TypeError' });
});

test('limits metadata and the browser entry point to the captured top-level HTTPS dashboard', () => {
  const metadata = generated.slice(0, generated.indexOf('// ==/UserScript=='));
  assert.match(metadata, /^\/\/ @version\s+1\.0\.2$/m);
  assert.deepEqual(metadata.match(/^\/\/ @(?:match|grant|noframes|connect|require).*$/gm), [
    '// @match        https://www.sofi.com/my/banking/accounts/', '// @grant        none', '// @noframes',
  ]);
  for (const [url, framed] of [[home, true], [home.replace('www.', ''), false],
    [home.replace('https:', 'http:'), false], [`${home}fake`, false], [`${home.slice(0, -1)}-fake`, false]]) {
    const window = {};
    window.top = framed ? {} : window;
    runInNewContext(generated, {
      window, location: new URL(url),
      get document() { assert.fail('The script tried to mount on an excluded page.'); },
      get fetch() { assert.fail('The script tried to fetch on an excluded page.'); },
    });
  }
});

test('redirects fail by default and opt-in follows only the page origin', async t => {
  async function origin(handler) {
    const server = createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
  }
  let outside = 0;
  const unrelated = await origin((request, response) => { outside++; response.end('outside'); });
  const page = await origin((request, response) => {
    if (request.url === '/final') return response.end('synthetic export');
    response.writeHead(302, { Location: request.url === '/same' ? '/final' : `${unrelated}/final` });
    response.end();
  });
  const { requestSameOrigin } = load({ fetch });
  const { signal } = new AbortController();
  assert.throws(() => requestSameOrigin(page, signal, { path: unrelated, allowSameOriginRedirect: true }), /page origin/);
  await assert.rejects(requestSameOrigin(page, signal, { path: '/same', redirect: 'follow' }));
  const response = await requestSameOrigin(page, signal, { path: '/same', allowSameOriginRedirect: true });
  assert.equal(await response.text(), 'synthetic export');
  await assert.rejects(requestSameOrigin(page, signal, {
    path: '/different', allowSameOriginRedirect: true, mode: 'cors', headers: { 'csrf-token': 'fake-token' },
  }));
  assert.equal(outside, 0);
});
