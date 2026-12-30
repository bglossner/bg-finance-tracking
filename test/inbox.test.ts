import assert from 'node:assert/strict';
import { chmod, lutimes, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInbox } from '../src/inbox.js';
import { readStatementBalance } from '../src/importers/chase.js';
import { parseAccounts } from '../src/importers/reader-registry.js';
import { InvalidStatement } from '../src/importers/source-adapter.js';
import { loadAccounts, privateDirectory, saveAccounts, withIntakeLock } from '../src/state/intake-state.js';

const now = new Date('2026-01-20T00:00:00Z');
const old = new Date('2026-01-01T00:00:00Z');
const routes = parseAccounts(JSON.stringify({
  checking: { actualAccount: 'Synthetic Checking', last4: '1234', filename: 'checking-*' },
  card: { actualAccount: 'Synthetic Card', last4: '5678', filename: 'card-*' },
}));
const fixture = (name: string) => readFile(`test/fixtures/${name}`);

async function setup(t: TestContext) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'bgfin-inbox-test-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const inbox = await privateDirectory(join(dataRoot, 'inbox'));
  const reports: string[] = [];
  const warnings: string[] = [];
  const calls: string[] = [];
  const options: Parameters<typeof runInbox>[0] = {
    dataRoot, repository: process.cwd(), routes, cutoff: '2025-06-01', budgetIdentity: 'synthetic-budget', minimumAgeSeconds: 10, staleDays: 10, now,
    report: message => reports.push(message), warn: message => warnings.push(message), showBalanceDifference: true,
    async importRows(account) { calls.push(account); return { added: 1, updated: 0 }; },
    async readStatement(contents, extension) {
      const postedDate = /<DTPOSTED>(\d{4})(\d{2})(\d{2})/.exec(contents.toString())?.slice(1).join('-') ?? '2026-01-02';
      return { rows: [{ postedDate, amountMinor: 10, imported_id: 'synthetic' }], balance: readStatementBalance(contents, extension) };
    },
  };
  async function drop(name: string, bytes: Buffer | string, date = old) {
    const path = join(inbox, name);
    await writeFile(path, bytes);
    await utimes(path, date, date);
  }
  const state = join(dataRoot, 'state');
  const quarantine = join(dataRoot, 'quarantine');
  async function reasons() {
    return Promise.all((await readdir(quarantine)).filter(name => name.endsWith('.reason.txt'))
      .map(name => readFile(join(quarantine, name), 'utf8')));
  }
  async function pending() {
    const directory = join(inbox, '.processing');
    return (await Promise.all((await readdir(directory)).map(name => readdir(join(directory, name))))).flat().sort();
  }
  return { dataRoot, inbox, reports, warnings, calls, options, drop, state, reasons, pending };
}

test('routes a subdirectory, routes by ACCTID, and quarantines conflicting or unknown routes', async t => {
  const env = await setup(t);
  await privateDirectory(join(env.inbox, 'checking'));
  await env.drop('checking/card-wins-by-directory.csv', 'synthetic csv');
  await env.drop('opaque.QFX', await fixture('card-synthetic.qfx'));
  await env.drop('checking-conflict.qfx', await fixture('card-synthetic.qfx'));
  await env.drop('unmatched.csv', 'synthetic csv');
  await env.drop('checking/wrong.qfx', await fixture('card-synthetic.qfx'));
  assert.equal(await runInbox(env.options), true);
  assert.deepEqual(env.calls, ['Synthetic Checking', 'Synthetic Card']);
  assert.deepEqual((await env.reasons()).sort(), [
    'Ambiguous statement account.\n', 'Statement account conflicts with the selected alias.\n', 'Unmatched statement account.\n',
  ]);
});

test('ignores temporary and recent files and quarantines junk and links without reading their targets', async t => {
  const env = await setup(t);
  for (const suffix of ['crdownload', 'part', 'download', 'TMP']) await env.drop(`checking.qfx.${suffix}`, 'partial');
  await env.drop('checking-recent.qfx', 'partial', now);
  await env.drop('junk.exe', 'junk');
  const target = join(env.dataRoot, 'outside');
  await writeFile(target, 'outside');
  await symlink(target, join(env.inbox, 'checking-link.csv'));
  await lutimes(join(env.inbox, 'checking-link.csv'), old, old);
  assert.equal(await runInbox(env.options), true);
  assert.deepEqual((await env.reasons()).sort(), ['Symbolic links are not accepted.\n', 'Unsupported file extension.\n']);
  assert.equal(await readFile(target, 'utf8'), 'outside');
  assert.deepEqual(await readdir(env.inbox), ['.processing', 'checking-recent.qfx', 'checking.qfx.TMP', 'checking.qfx.crdownload', 'checking.qfx.download', 'checking.qfx.part']);
  assert.deepEqual(env.calls, []);
});

test('reports recent SoFi drops across inbox, alias and processing folders and imports them after the wait', async t => {
  const env = await setup(t);
  const sofiRoutes = parseAccounts(JSON.stringify({
    checking: { bank: 'sofi', actualAccount: 'Imaginary SoFi', last4: '0001', filename: 'sofi-*.csv' },
  }));
  const options = { ...env.options, routes: sofiRoutes, readStatement: undefined };
  const csv = await fixture('sofi-synthetic.csv');
  await privateDirectory(join(env.inbox, 'checking'));
  const processing = await privateDirectory(join(env.inbox, '.processing'));
  await privateDirectory(join(processing, 'checking.abc123'));
  await env.drop('sofi-fresh.csv', csv, new Date(now.getTime() - 400));
  await env.drop('checking/native.csv', csv, new Date(now.getTime() - 9100));
  await env.drop('.processing/checking.abc123/held.csv', csv, new Date(now.getTime() - 3500));
  await env.drop('checking/temporary.csv.part', csv, now);

  assert.equal(await runInbox(options), true);
  assert.equal(env.reports.filter(message => message.includes('too new')).length, 1);
  assert.ok(env.reports.includes('3 files are too new to import yet. Run again in 10s.'));
  assert.deepEqual(env.calls, []);
  assert.deepEqual(await env.pending(), ['held.csv']);
  assert.deepEqual(await env.reasons(), []);

  env.reports.length = 0;
  assert.equal(await runInbox({ ...options, now: new Date(now.getTime() + 10_000) }), true);
  assert.ok(env.reports.some(message => message.startsWith('checking: 3 files processed')));
  assert.ok(env.reports.every(message => !message.includes('too new')));
  assert.deepEqual(await env.pending(), []);
  assert.deepEqual(await readdir(join(env.inbox, 'checking')), ['temporary.csv.part']);
});

test('writes a fixed quarantine reason for an unexpected reader error message', async t => {
  const env = await setup(t);
  const bofaRoutes = parseAccounts(JSON.stringify({
    card: { bank: 'bofa', family: 'card', actualAccount: 'Imaginary Card', last4: '0004', filename: 'card-*.csv' },
  }));
  await env.drop('card-example.csv', 'synthetic csv');
  assert.equal(await runInbox({
    ...env.options, routes: bofaRoutes,
    async readStatement() { throw new InvalidStatement('Unexpected parser details with synthetic private fields'); },
  }), true);
  assert.deepEqual(await env.reasons(), ['Statement was rejected.\n']);
  assert.deepEqual(env.calls, []);
});

test('identifies an unsafe intake directory by its role', async t => {
  for (const [path, role] of [
    ['inbox', 'inbox'], ['inbox/.processing', 'processing'],
    ['archive', 'archive'], ['quarantine', 'quarantine'], ['state', 'state'],
  ]) {
    await t.test(role, async subtest => {
      const env = await setup(subtest);
      const directory = await privateDirectory(join(env.dataRoot, path));
      await chmod(directory, 0o755);
      await assert.rejects(runInbox(env.options), { message: `Check the ${role} directory ownership and permissions.` });
    });
  }
});

test('reports folder roles for rejected alias access and claimed archive work', async t => {
  const env = await setup(t);
  const aliasFolder = await privateDirectory(join(env.inbox, 'checking'));
  await env.drop('checking/statement.qfx', await fixture('checking-synthetic.qfx'));
  for (const mode of [0o755, 0o500, 0o400]) {
    await chmod(aliasFolder, mode);
    env.warnings.length = 0;
    assert.equal(await runInbox(env.options), false);
    assert.ok(env.warnings.includes('Check the alias folder directory ownership and permissions.'));
    assert.deepEqual(await env.pending(), []);
  }

  await chmod(aliasFolder, 0o700);
  const archive = await privateDirectory(join(env.dataRoot, 'archive/checking'));
  const annualArchive = await privateDirectory(join(archive, '2026'));
  for (const mode of [0o500, 0o300]) {
    await chmod(annualArchive, mode);
    env.warnings.length = 0;
    assert.equal(await runInbox(env.options), false);
    assert.ok(env.warnings.includes('Check the archive directory ownership and permissions.'));
    assert.deepEqual(await env.pending(), ['statement.qfx']);
  }
  assert.deepEqual(env.calls, []);
});

test('checks quarantine permissions before moving the file', async t => {
  const env = await setup(t);
  const quarantine = await privateDirectory(join(env.dataRoot, 'quarantine'));
  await chmod(quarantine, 0o300);
  await env.drop('unmatched.csv', 'synthetic csv');
  assert.equal(await runInbox(env.options), false);
  assert.ok(env.warnings.includes('Check the quarantine directory ownership and permissions.'));
  assert.deepEqual(await env.pending(), ['unmatched.csv']);
  await chmod(quarantine, 0o700);
  assert.deepEqual(await env.reasons(), []);
});

test('keeps a later drop pending when an earlier claimed folder is read-only', async t => {
  const env = await setup(t);
  const earlier = await fixture('checking-synthetic.qfx');
  const processing = await privateDirectory(join(env.inbox, '.processing'));
  const claimed = await privateDirectory(join(processing, 'checking.abc123'));
  await env.drop('.processing/checking.abc123/earlier.qfx', earlier);
  await env.drop('checking-later.qfx', earlier.toString().replaceAll('20260101', '20260106'));
  await chmod(claimed, 0o500);
  try {
    assert.equal(await runInbox(env.options), false);
    assert.ok(env.warnings.includes('Check the processing directory ownership and permissions.'));
    assert.deepEqual(await env.calls, []);
    assert.deepEqual(await env.pending(), ['checking-later.qfx', 'earlier.qfx']);
  } finally {
    await chmod(claimed, 0o700);
  }
});

test('QFX-only intake accepts uppercase QFX and quarantines other formats before parsing', async t => {
  const env = await setup(t);
  await env.drop('checking-synthetic.QFX', await fixture('checking-synthetic.qfx'));
  await env.drop('card-synthetic.ofx', await fixture('card-synthetic.qfx'));
  await env.drop('card-synthetic.csv', 'synthetic csv');
  assert.equal(await runInbox({ ...env.options, acceptedExtensions: ['.qfx'] }), true);
  assert.deepEqual(env.calls, ['Synthetic Checking']);
  assert.deepEqual(await env.reasons(), ['Unsupported file extension.\n', 'Unsupported file extension.\n']);
});

test('reports an incorrect Actual balance after importing a statement with LEDGERBAL', async t => {
  const env = await setup(t);
  let actualBalance = 4990; // Synthetic existing balance before the new ten-cent debit.
  env.options.importRows = async () => ({ added: 1, updated: 0 });
  await env.drop('checking-history.csv', 'prior synthetic import');
  assert.equal(await runInbox(env.options), true);
  assert.ok(env.reports.includes('checking: balance check: skipped (CSV has no statement balance).'));

  env.options.importRows = async (_, __, { balance, setStartingBalance }) => {
    actualBalance -= 10;
    assert.ok(balance);
    assert.equal(setStartingBalance, false);
    return { added: 1, updated: 0, balanceCheck: { date: balance.asOf, difference: BigInt(actualBalance - balance.amountMinor) } };
  };
  await env.drop('checking-current.qfx', await fixture('checking-synthetic.qfx'));
  assert.equal(await runInbox(env.options), true);
  assert.equal(actualBalance, 4980);
  assert.match(env.reports.join('\n'), /checking: balance check: off by -0\.20 as of 2026-01-02/);
  assert.match(env.reports.join('\n'), /--set-starting-balance checking/);
  const saved = JSON.parse(await readFile(join(env.state, 'accounts.json'), 'utf8'));
  assert.deepEqual(saved.checking.lastBalanceCheck, { status: 'mismatch', date: '2026-01-02' });
  assert.doesNotMatch(JSON.stringify(saved), /5000|4980|difference/);
});

test('imports chronological jobs and archives exact duplicate hashes without resending', async t => {
  const env = await setup(t);
  const initial = await fixture('checking-synthetic.qfx');
  const later = Buffer.from(initial.toString().replaceAll('20260101', '20260106'));
  await env.drop('a.qfx', later);
  await env.drop('z.qfx', initial);
  const posted: string[] = [];
  env.options.importRows = async (_, rows, statement) => {
    if (!statement.skipTransactions) posted.push(rows[0].postedDate);
    return { added: statement.skipTransactions ? 0 : 1, updated: 0 };
  };
  assert.equal(await runInbox(env.options), true);
  assert.deepEqual(posted, ['2026-01-01', '2026-01-06']);
  await env.drop('another-name.qfx', initial);
  assert.equal(await runInbox(env.options), true);
  assert.equal(posted.length, 2);
  assert.match(env.reports.at(-2)!, /1 files processed \(1 duplicates\), 0 added, 0 updated, 1 skipped.*next export from: 2026-01-03/);
  const archived = await readdir(join(env.dataRoot, 'archive/checking/2026'));
  assert.equal(archived.length, 3);
  assert.equal(archived.filter(name => name.includes('-duplicate-')).length, 1);
});

test('rebases only the selected alias using its newest ledger, including an exact re-drop', async t => {
  const env = await setup(t);
  const checking = await fixture('checking-synthetic.qfx');
  const older = checking.toString().replace('<DTASOF>20260102</LEDGERBAL>', '<DTASOF>20260101</LEDGERBAL>');
  const card = await fixture('card-synthetic.qfx');
  const checks: { account: string; date?: string; set: boolean; replay: boolean }[] = [];
  env.options.importRows = async (account, _, { balance, setStartingBalance, skipTransactions }) => {
    checks.push({ account, date: balance?.asOf, set: setStartingBalance, replay: skipTransactions });
    return { added: skipTransactions ? 0 : 1, updated: 0,
      balanceCheck: balance && { date: balance.asOf, difference: 0n } };
  };
  await env.drop('checking-newest.qfx', checking);
  await env.drop('card-current.qfx', card);
  assert.equal(await runInbox(env.options), true);
  assert.deepEqual(checks.splice(0).map(check => check.set), [true, true]);

  await env.drop('checking-newest.qfx', checking);
  await env.drop('checking-older.qfx', older);
  await env.drop('card-current.qfx', card);
  assert.equal(await runInbox({ ...env.options, setStartingBalance: 'checking' }), true);
  assert.deepEqual(checks, [
    { account: 'Synthetic Checking', date: '2026-01-01', set: false, replay: false },
    { account: 'Synthetic Checking', date: '2026-01-02', set: true, replay: true },
    { account: 'Synthetic Card', date: '2026-01-02', set: false, replay: true },
  ]);
  const state = await loadAccounts(env.state, env.options.warn);
  assert.deepEqual(state.get('checking')?.lastBalanceCheck, { status: 'ok', date: '2026-01-02' });
  assert.equal(state.get('checking')?.importedHashes.length, 2);
  assert.equal(await runInbox({ ...env.options, setStartingBalance: 'checking' }), false);
  assert.ok(env.warnings.some(message => message.includes('starting balance was not set')));

  checks.length = 0;
  await env.drop('checking-newest.qfx', checking);
  await env.drop('card-current.qfx', card);
  assert.equal(await runInbox({ ...env.options, setStartingBalance: ['checking', 'card'] }), true);
  assert.deepEqual(checks.map(({ account, set }) => [account, set]), [
    ['Synthetic Checking', true], ['Synthetic Card', true],
  ]);
  assert.ok(env.reports.includes('checking: starting balance: reset'));
  assert.ok(env.reports.includes('card: starting balance: reset'));
});

test('conditional reset-all picks the newest balance and carries dates from earlier jobs', async t => {
  const env = await setup(t);
  const configured = parseAccounts(JSON.stringify({
    checking: { actualAccount: 'Synthetic Checking', last4: '1234', filename: 'checking-*' },
    card: { actualAccount: 'Synthetic Card', last4: '5678', filename: 'card-*' },
    bofa: { bank: 'bofa', family: 'card', actualAccount: 'Imaginary BofA', last4: '0004', filename: 'bofa*.csv' },
    empty: { actualAccount: 'Imaginary Empty', last4: '0005', filename: 'empty*' },
  }));
  const checking = await fixture('checking-synthetic.qfx');
  const older = checking.toString().replace('<DTASOF>20260102</LEDGERBAL>', '<DTASOF>20260101</LEDGERBAL>')
    .replaceAll('<DTPOSTED>20260101', '<DTPOSTED>20260107');
  await env.drop('checking-renewed.qfx', checking);
  await env.drop('checking-later-row-older-balance.qfx', older);
  await env.drop('card-current.qfx', await fixture('card-synthetic.qfx'));
  await env.drop('bofa-card.csv', await fixture('bofa-card-synthetic.csv'));
  const checks: unknown[][] = [];
  assert.equal(await runInbox({ ...env.options, routes: configured, setStartingBalanceAll: true,
    async importRows(account, _rows, statement) {
      checks.push([account, statement.setStartingBalance, statement.balance?.asOf, statement.resetIfCurrent]);
      return { added: 1, updated: 0, ...(statement.resetIfCurrent &&
        { startingBalanceReset: account === 'Synthetic Checking' ? 'stale' : 'reset' }) };
    },
  }), true);
  assert.deepEqual(checks, [
    ['Synthetic Checking', false, '2026-01-01', undefined],
    ['Synthetic Checking', true, '2026-01-02', { latestPostedDate: '2026-01-07' }],
    ['Synthetic Card', true, '2026-01-02', { latestPostedDate: undefined }],
    ['Imaginary BofA', false, undefined, undefined],
  ]);
  assert.deepEqual(env.reports.filter(line => line.includes('starting balance:')), [
    'checking: starting balance: skipped (balance older than latest transaction)',
    'card: starting balance: reset',
    'bofa: starting balance: skipped (no statement balance)',
    'empty: starting balance: skipped (no statement balance)',
  ]);
});

test('rejects conflicting, duplicate or unknown reset selections before claiming files', async t => {
  const env = await setup(t);
  await env.drop('checking-waiting.qfx', await fixture('checking-synthetic.qfx'));
  await assert.rejects(runInbox({ ...env.options, setStartingBalanceAll: true, setStartingBalance: ['checking'] }), /Choose --set-starting-balance-all/);
  await assert.rejects(runInbox({ ...env.options, setStartingBalance: ['checking', 'checking'] }), /Duplicate account alias/);
  await assert.rejects(runInbox({ ...env.options, setStartingBalance: ['checking', 'unknown'] }), /Unknown account alias/);
  assert.deepEqual(await readdir(env.inbox), ['checking-waiting.qfx']);
});

test('continues other accounts after an ambiguous failure and advances only successful checkpoints', async t => {
  const env = await setup(t);
  await env.drop('one.qfx', await fixture('checking-synthetic.qfx'));
  await env.drop('two.qfx', await fixture('card-synthetic.qfx'));
  const later = (await fixture('checking-synthetic.qfx')).toString().replaceAll('20260101', '20260106');
  await env.drop('later.qfx', later);
  const attempted: string[] = [];
  const accept = env.options.importRows;
  env.options.importRows = async (account, rows, statement) => {
    if (account === 'Synthetic Checking') {
      attempted.push(rows[0].postedDate);
      throw new Error('ambiguous sync with sensitive payload');
    }
    return accept(account, rows, statement);
  };
  assert.equal(await runInbox(env.options), false);
  assert.deepEqual(attempted, ['2026-01-01']);
  assert.deepEqual(await env.pending(), ['later.qfx', 'one.qfx']);
  let accounts = await loadAccounts(env.state, env.options.warn);
  assert.equal(accounts.has('checking'), false);
  assert.ok(accounts.get('card')?.latestPostedDate);
  assert.match(env.reports[0], /latest posted: none, next export from: 2025-06-01/);
  assert.ok(env.warnings.every(message => !message.includes('sensitive')));
  assert.equal(await runInbox({ ...env.options, importRows: accept }), true);
  accounts = await loadAccounts(env.state, env.options.warn);
  assert.equal(accounts.get('checking')?.latestPostedDate, '2026-01-06');
  assert.equal(accounts.get('checking')?.lastRun, now.toISOString());
});

test('atomically replaces private state and recovers missing and corrupt files', async t => {
  const env = await setup(t);
  await privateDirectory(env.state);
  assert.equal((await loadAccounts(env.state, env.options.warn)).size, 0);
  const path = join(env.state, 'accounts.json');
  await writeFile(path, '{', { mode: 0o600 });
  assert.equal((await loadAccounts(env.state, env.options.warn)).size, 0);
  const [corrupt] = await readdir(env.state);
  assert.match(corrupt, /^accounts\.corrupt-.*\.json$/);
  assert.equal(await readFile(join(env.state, corrupt), 'utf8'), '{');
  await saveAccounts(env.state, new Map());
  const before = await stat(path);
  const next = new Map([['checking', { identity: 'b'.repeat(64), lastRun: now.toISOString(), importedHashes: ['a'.repeat(64)] }]]);
  await saveAccounts(env.state, next);
  const after = await stat(path);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.deepEqual(await loadAccounts(env.state, env.options.warn), next);
  assert.deepEqual((await readdir(env.state)).sort(), [corrupt, 'accounts.json'].sort());
});

test('rejects concurrent intake and clears stale PID records without signalling', async t => {
  const env = await setup(t);
  await privateDirectory(env.state);
  const path = join(env.state, 'import.lock');
  await writeFile(path, '99999999\n', { mode: 0o600 });
  await withIntakeLock(env.state, async () => {
    assert.equal(await readFile(path, 'utf8'), `${process.pid}\n`);
    await assert.rejects(withIntakeLock(env.state, async () => assert.fail('lock reentered')), /lock is held/);
  });
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('parses checking and card QFX dropped together in the container', { skip: !process.env.BGFIN_CONTAINER_TESTS }, async t => {
  const env = await setup(t);
  await env.drop('one.QFX', await fixture('checking-synthetic.qfx'));
  await env.drop('two.OfX', await fixture('card-synthetic.qfx'));
  assert.equal(await runInbox({ ...env.options, readStatement: undefined, async importRows(account, rows) {
    env.calls.push(account);
    return { added: rows.length, updated: 0 };
  } }), true);
  assert.deepEqual(env.calls, ['Synthetic Checking', 'Synthetic Card']);
  assert.match(env.reports.join('\n'), /checking: 1 files processed .*1 added.*next export from: 2025-12-29/);
  assert.match(env.reports.join('\n'), /card: 1 files processed .*2 added.*next export from:/);
  assert.deepEqual(await env.pending(), []);
});

test('an atomic second drop with the same basename stays separate from the claimed job', async t => {
  const env = await setup(t);
  const initial = await fixture('checking-synthetic.qfx');
  await env.drop('same.qfx', initial);
  const later = initial.toString().replaceAll('20260101', '20260106');
  const accept = env.options.importRows;
  env.options.importRows = async (account, rows, statement) => {
    await env.drop('same.qfx', later);
    return accept(account, rows, statement);
  };
  assert.equal(await runInbox(env.options), true);
  assert.equal(await readFile(join(env.inbox, 'same.qfx'), 'utf8'), later);
  const archive = join(env.dataRoot, 'archive/checking/2026');
  const [saved] = await readdir(archive);
  assert.deepEqual(await readFile(join(archive, saved)), initial);
  assert.equal(await runInbox({ ...env.options, importRows: accept }), true);
  assert.equal((await loadAccounts(env.state, env.options.warn)).get('checking')?.latestPostedDate, '2026-01-06');
});

test('does not reuse hashes or dates against a different budget', async t => {
  const env = await setup(t);
  await env.drop('original.qfx', await fixture('checking-synthetic.qfx'));
  assert.equal(await runInbox(env.options), true);
  await env.drop('repeat.qfx', await fixture('checking-synthetic.qfx'));
  await assert.rejects(runInbox({ ...env.options, budgetIdentity: 'different-budget' }), /destination changed/);
  assert.deepEqual(await readdir(env.inbox), ['.processing', 'repeat.qfx']);
  assert.equal(env.calls.length, 1);
});

test('retains routed files when the parser is unavailable and continues a healthy account', async t => {
  const env = await setup(t);
  const first = await fixture('checking-synthetic.qfx');
  await env.drop('first.qfx', first);
  await env.drop('later.qfx', first.toString().replaceAll('20260101', '20260106'));
  await env.drop('card.qfx', await fixture('card-synthetic.qfx'));
  const parse = env.options.readStatement!;
  env.options.readStatement = async (contents, extension, bank) => {
    if (contents.equals(first)) throw new Error('synthetic parser outage');
    return parse(contents, extension, bank);
  };
  assert.equal(await runInbox(env.options), false);
  assert.deepEqual(env.calls, ['Synthetic Card']);
  assert.deepEqual(await env.pending(), ['first.qfx', 'later.qfx']);
  assert.deepEqual(await env.reasons(), []);
});

test('a changed claimed file stays pending and stops that account', async t => {
  const env = await setup(t);
  const initial = await fixture('checking-synthetic.qfx');
  await env.drop('first.qfx', initial);
  await env.drop('later.qfx', initial.toString().replaceAll('20260101', '20260106'));
  await env.drop('card.qfx', await fixture('card-synthetic.qfx'));
  const parse = env.options.readStatement!;
  env.options.readStatement = async (bytes, extension, bank) => {
    if (bytes.equals(initial)) {
      const processing = join(env.inbox, '.processing');
      for (const directory of await readdir(processing)) {
        if ((await readdir(join(processing, directory))).includes('first.qfx')) {
          await writeFile(join(processing, directory, 'first.qfx'), 'changed synthetic contents');
        }
      }
    }
    return parse(bytes, extension, bank);
  };
  assert.equal(await runInbox(env.options), false);
  assert.deepEqual(env.calls, ['Synthetic Card']);
  assert.deepEqual(await env.pending(), ['first.qfx', 'later.qfx']);
});

test('real intake accepts SoFi CSV by glob or alias and pending-only files leave the first balance available', async t => {
  const env = await setup(t);
  const sofiRoutes = parseAccounts(JSON.stringify({
    checking: { actualAccount: 'Imaginary SoFi', last4: '0001', filename: 'SoFi0001_Activity*.csv', bank: 'sofi' },
    chase: { actualAccount: 'Imaginary Chase', last4: '0002', filename: '*.csv' },
  }));
  const options: Parameters<typeof runInbox>[0] = { ...env.options, routes: sofiRoutes, acceptedExtensions: ['.qfx', '.csv'] as const,
    acceptReader: (bank, extension) => bank !== 'chase' || extension !== '.csv', readStatement: undefined };
  await env.drop('Chase-rejected.csv', 'synthetic csv');
  await privateDirectory(join(env.inbox, 'chase'));
  await env.drop('chase/Chase-rejected-explicit.csv', 'synthetic csv');
  const exportFile = await fixture('sofi-synthetic.csv');
  const pendingOnly = exportFile.toString().split('\n').slice(0, 2).join('\n');
  await env.drop('SoFi0001_Activity_pending.csv', pendingOnly);
  assert.equal(await runInbox(options), true);
  assert.deepEqual(await env.reasons(), ['Unsupported file extension.\n', 'Unsupported file extension.\n']);
  assert.ok(env.reports.includes('checking: skipped pending: 1'));
  assert.equal((await loadAccounts(env.state, options.warn)).has('checking'), false);
  assert.deepEqual(env.calls, []);

  await privateDirectory(join(env.inbox, 'checking'));
  await env.drop('checking/renamed.csv', exportFile);
  let checked = false;
  options.importRows = async (account, rows, { balance, setStartingBalance }) => {
    assert.equal(account, 'Imaginary SoFi');
    assert.equal(rows.length, 4);
    assert.deepEqual(balance, { amountMinor: 10440, asOf: '2026-01-04' });
    assert.equal(setStartingBalance, true);
    checked = true;
    return { added: 4, updated: 0, balanceCheck: { date: balance!.asOf, difference: 0n } };
  };
  assert.equal(await runInbox(options), true);
  assert.ok(checked);
  assert.ok(env.reports.includes('checking: balance check: matches as of 2026-01-04'));
});
