import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const core = readFileSync(new URL('../../userscripts/core.js', import.meta.url), 'utf8');
const today = '2026-02-01';
const prefix = 'bgfin.userscript.synthetic.v1.date.';
const accounts = ['First', 'Second', 'Third'].map(label => ({ key: label, label }));

class Element {
  children = [];
  attributes = new Map();
  events = new Map();
  value = '';
  textContent = '';
  hidden = false;
  disabled = false;

  constructor(tag) { this.tag = tag; }
  append(...children) {
    for (const child of children) child.parent = this;
    this.children.push(...children);
  }
  attachShadow() { return (this.shadow = new Element('shadow')); }
  replaceChildren() { this.children = []; }
  remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
  setAttribute(key, value) { this.attributes.set(key, value); }
  addEventListener(name, listener) { this.events.set(name, listener); }
  emit(name) { this.events.get(name)?.(); }
  click() { this.emit('click'); }
}

function descendants(element, predicate) {
  return element.children.flatMap(child => [
    ...(predicate(child) ? [child] : []), ...descendants(child, predicate),
  ]);
}

async function waitFor(check) {
  for (let round = 0; round < 30; round++) {
    if (check()) return;
    await setImmediate();
  }
  assert.fail('The synthetic panel did not finish');
}

async function openPanel({ saved = [['First', '2025-12-20'], ['Third', '2026-01-28']], refused } = {}) {
  const storage = new Map(saved.map(([key, value]) => [prefix + key, value]));
  const requests = [];
  const downloads = [];
  const location = new URL('https://synthetic.test/dashboard');
  const adapter = {
    id: 'synthetic', label: 'Synthetic', origins: [location.origin], formats: ['CSV'],
    isReadyPage: () => true,
    async listAccounts() { return accounts; },
    async fetchDownload(_ctx, account, from, to) {
      requests.push({ account: account.key, from, to });
      return account.key === refused ? null : new Response('Synthetic CSV');
    },
    validateResponse: () => ({ ok: true }),
    filename: (account, from, to) => `${account.key}_${from}_${to}.csv`,
  };
  const document = {
    body: new Element('body'),
    createElement(tag) {
      const element = new Element(tag);
      if (tag === 'a') element.click = () => downloads.push(element.download);
      return element;
    },
  };
  const window = { addEventListener() {} };
  window.top = window;
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [2026, 1, 1, 12])); }
  }
  runInNewContext(`${core}\nmountPanel(adapter);`, {
    adapter, AbortController, Date: FixedDate, document, location, window,
    CSSStyleSheet: class { replaceSync() {} },
    navigator: { locks: { async request(_name, options, callback = options) { return callback({}); } } },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    URL: { createObjectURL: () => 'blob:synthetic', revokeObjectURL() {} },
    setTimeout: queueMicrotask,
  });
  const shadow = document.body.children[0].shadow;
  const [disclosure] = descendants(shadow, node => node.tag === 'details');
  disclosure.open = true;
  disclosure.emit('toggle');
  const find = (match) => descendants(shadow, match);
  await waitFor(() => find(node => node.tag === 'article').length === accounts.length);
  const [batch] = find(node => node.tag === 'fieldset' && node.attributes.get('aria-label') === 'Download all date range');
  assert.ok(batch, 'The panel has a shared date range');
  const rows = find(node => node.tag === 'article');
  const batchButton = descendants(batch, node => node.textContent === 'Download all')[0];
  return { batch, batchButton, rows, requests, downloads, storage };
}

const inputs = group => descendants(group, node => node.tag === 'input');
const values = group => inputs(group).map(node => node.value);
const button = (group, label) => descendants(group, node => node.tag === 'button' && node.textContent === label)[0];
const contents = group => descendants(group, node => node.tag === 'p').map(node => node.textContent).join('\n');

function edit(group, from, to) {
  for (const [index, input] of inputs(group).entries()) {
    input.value = [from, to][index];
    input.emit('input');
  }
}

test('the shared range uses the earliest per-account default start and today', async () => {
  const panel = await openPanel();
  assert.deepEqual(panel.rows.map(values), [
    ['2025-12-17', today], ['2026-01-02', today], ['2026-01-25', today],
  ]);
  assert.deepEqual(values(panel.batch), ['2025-12-17', today]);
  const withoutOlderCheckpoint = await openPanel({ saved: [['Third', '2026-01-28']] });
  assert.deepEqual(values(withoutOlderCheckpoint.batch), ['2026-01-02', today]);
});

test('editing the shared dates updates all rows and a single download uses its row override', async () => {
  const { batch, rows, requests, downloads } = await openPanel();
  edit(batch, '2026-01-06', '2026-01-23');
  assert.deepEqual(rows.map(values), Array.from({ length: 3 }, () => ['2026-01-06', '2026-01-23']));
  edit(rows[1], '2026-01-08', '2026-01-24');
  assert.deepEqual(values(batch), ['2026-01-06', '2026-01-23']);
  button(rows[1], 'Download CSV').click();
  await waitFor(() => downloads.length === 1 && !batch.disabled);
  assert.deepEqual(requests, [{ account: 'Second', from: '2026-01-08', to: '2026-01-24' }]);
});

test('Download all uses the shared range, continues after a refusal and confirms each saved end separately', async () => {
  const { batch, batchButton, rows, requests, downloads, storage } = await openPanel({ refused: 'First' });
  edit(batch, '2026-01-06', '2026-01-30');
  edit(rows[1], '2026-01-09', '2026-01-24');
  batchButton.click();
  await waitFor(() => downloads.length === 2 && !batch.disabled);
  assert.deepEqual(requests, accounts.map(({ key }) => ({ account: key, from: '2026-01-06', to: '2026-01-30' })));
  assert.deepEqual(rows.map(values), Array.from({ length: 3 }, () => ['2026-01-06', '2026-01-30']));
  assert.match(contents(rows[0]), /cannot cover this date range/);
  assert.equal(button(rows[0], 'Confirm file saved').hidden, true);
  assert.equal(storage.get(prefix + 'Second'), undefined);
  assert.equal(storage.get(prefix + 'Third'), '2026-01-28');
  button(rows[1], 'Confirm file saved').click();
  await waitFor(() => storage.get(prefix + 'Second') === '2026-01-30');
  assert.equal(storage.get(prefix + 'Third'), '2026-01-28');
  button(rows[2], 'Confirm file saved').click();
  await waitFor(() => storage.get(prefix + 'Third') === '2026-01-30');
  assert.equal(storage.get(prefix + 'First'), '2025-12-20');
});

test('an invalid shared range shows row validation and sends no requests', async () => {
  const { batch, batchButton, rows, requests } = await openPanel();
  for (const [from, to] of [['2026-01-28', '2026-01-20'], ['2026-01-28', '2026-02-02']]) {
    edit(batch, from, to);
    batchButton.click();
    await waitFor(() => !batch.disabled);
    assert.ok(rows.every(row => contents(row).includes('Choose a valid date range ending today or earlier.')));
  }
  assert.deepEqual(requests, []);
});
