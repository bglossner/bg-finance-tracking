import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const userscripts = new URL('../../userscripts/', import.meta.url);
const launcher = readFileSync(new URL('bank-launcher.user.js', userscripts), 'utf8');
const adapters = new URL('adapters/', userscripts);
const menuLabel = 'Open all bank import sites';

const expectedUrls = readdirSync(adapters)
  .filter(name => name.endsWith('.js') && !name.startsWith('_'))
  .map(name => {
    const [metadata] = readFileSync(new URL(name, adapters), 'utf8').split('// ==/UserScript==');
    const [, launchUrl] = /^\/\/ @launchUrl\s+(\S+)$/m.exec(metadata);
    const url = new URL(launchUrl);
    const origins = [...metadata.matchAll(/^\/\/ @match\s+(\S+)$/gm)].map(([, match]) => new URL(match).origin);
    assert.equal(url.protocol, 'https:', name);
    assert.equal(url.username, '', name);
    assert.equal(url.password, '', name);
    assert.ok(origins.includes(url.origin), name);
    return url.href;
  })
  .sort();

test('the launcher declares only the two Google routes and the menu and tab grants', () => {
  const [metadata] = launcher.split('// ==/UserScript==');
  const directives = key => [...metadata.matchAll(new RegExp(`^// @${key}\\s+(\\S+)$`, 'gm'))].map(([, value]) => value);
  assert.deepEqual(directives('match'), ['https://www.google.com/', 'https://www.google.com/webhp*']);
  assert.deepEqual(directives('grant').sort(), [
    'GM.openInTab', 'GM.registerMenuCommand', 'GM_openInTab', 'GM_registerMenuCommand',
  ].sort());
  assert.match(metadata, /^\/\/ @noframes$/m);
  assert.doesNotMatch(metadata, /^\/\/ @(?:connect|require|include|resource)\b/m);
});

function registeredCommand(makeApis) {
  const commands = [];
  runInNewContext(launcher, {
    ...makeApis((label, click) => commands.push({ label, click })),
    get document() { assert.fail('The launcher accessed the page DOM.'); },
    get fetch() { assert.fail('The launcher accessed fetch.'); },
    get XMLHttpRequest() { assert.fail('The launcher accessed XMLHttpRequest.'); },
  });
  assert.deepEqual(commands.map(command => command.label), [menuLabel]);
  return commands[0].click;
}

test('Tampermonkey and Greasemonkey each open every adapter URL in the background on demand', () => {
  for (const makeApis of [
    (register, open) => ({ GM_registerMenuCommand: register, GM_openInTab: open }),
    (register, open) => ({ GM: { registerMenuCommand: register, openInTab: open } }),
  ]) {
    const opened = [];
    const click = registeredCommand(register => makeApis(register, (url, background) => {
      assert.equal(background, true);
      opened.push(url);
    }));
    assert.deepEqual(opened, []);
    click();
    assert.deepEqual(opened.sort(), expectedUrls);
  }
});

test('without a tab API the menu uses isolated popups even if the browser blocks one', () => {
  const opened = [];
  const click = registeredCommand(register => ({
    GM_registerMenuCommand: register,
    window: {
      open(url, target, features) {
        assert.equal(target, '_blank');
        assert.equal(features, 'noopener,noreferrer');
        opened.push(url);
        return null;
      },
    },
  }));
  assert.deepEqual(opened, []);
  click();
  assert.deepEqual(opened.sort(), expectedUrls);
});
