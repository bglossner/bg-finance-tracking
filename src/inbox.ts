import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdtemp, open, readdir, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ImportResult, ImportRow, StatementImport } from './actual.js';
import { atImportStage, ImportFailure, importFailureMessage, importMessages } from './import-diagnostics.js';
import quarantineReasons from './importers/quarantine-reasons.json' with { type: 'json' };
import { matchStatement, readStatement, statementExtension, statementHash, type ReaderFilter, type RoutedStatement, type Routes } from './importers/reader-registry.js';
import { InvalidStatement, type StatementExtension } from './importers/source-adapter.js';
import { nextExportWindow } from './state/export-window.js';
import {
  createDataRoot, directoryAccessError, isMissing, loadAccounts, privateDirectory,
  requirePrivateDirectory, requireWritableDirectory, saveAccounts, syncDirectory, withIntakeLock, type AccountState,
} from './state/intake-state.js';

interface ImportOptions {
  dataRoot: string;
  repository: string;
  routes: Routes;
  cutoff: string;
  budgetIdentity: string;
  now?: Date;
  report: (message: string) => void;
  warn: (message: string) => void;
  showBalanceDifference?: boolean;
  importRows: (account: string, rows: ImportRow[], statement: StatementImport) => Promise<ImportResult>;
}

interface Options extends ImportOptions {
  setStartingBalance?: string | readonly string[];
  setStartingBalanceAll?: boolean;
  minimumAgeSeconds: number;
  staleDays: number;
  acceptedExtensions?: readonly StatementExtension[];
  acceptReader?: ReaderFilter;
  readStatement?: typeof readStatement;
}

interface Candidate {
  path: string;
  info: Stats;
  alias?: string;
}

type Job = Candidate & RoutedStatement & {
  earliest?: string;
  latest?: string;
};

function sameFile(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

async function unchanged(candidate: Candidate): Promise<boolean> {
  return lstat(candidate.path).then(info => sameFile(candidate.info, info), error => {
    if (isMissing(error)) return false;
    throw error;
  });
}

async function snapshot(candidate: Candidate): Promise<Buffer | undefined> {
  const file = await open(candidate.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || !sameFile(candidate.info, before)) return undefined;
    const contents = await file.readFile();
    if (sameFile(before, await file.stat()) && await unchanged(candidate)) return contents;
  } finally {
    await file.close();
  }
}

const safeAlias = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

const temporarySuffix = /\.(crdownload|part|download|tmp)$/i;

async function claimInbox(
  inbox: string, processing: string, cutoff: number, deferRecent: (mtimeMs: number) => void,
  warn: (error: unknown) => void, alias?: string,
): Promise<void> {
  const role = alias === undefined ? 'inbox' : 'alias folder';
  const directory = await open(inbox, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(error => {
    throw directoryAccessError(error, role);
  });
  const source = `/proc/self/fd/${directory.fd}`;
  try {
    requirePrivateDirectory(await directory.stat(), role);
    const canonical = await realpath(source);
    for (const name of (await readdir(source)).sort()) {
      if (name === '.processing' || temporarySuffix.test(name)) continue;
      const path = join(source, name);
      try {
        const info = await lstat(path).catch(error => { throw directoryAccessError(error, role); });
        if (info.isDirectory()) {
          if (alias === undefined && safeAlias.test(name)) await claimInbox(path, processing, cutoff, deferRecent, warn, name);
        } else if (info.mtimeMs <= cutoff) {
          requirePrivateDirectory(await directory.stat(), role, true);
          await requireWritableDirectory(processing, 'processing');
          // Claim before reading so an atomic producer drop with the same
          // basename can only replace the inbox entry, never the claimed file.
          if (await realpath(source) !== canonical) throw new ImportFailure('inboxMoved');
          const claimed = await mkdtemp(join(processing, `${alias ?? '_'}.`)).catch(error => {
            throw directoryAccessError(error, 'processing');
          });
          await syncDirectory(processing, 'processing');
          try {
            await rename(path, join(claimed, name));
          } catch (error) {
            await rmdir(claimed);
            throw error;
          }
          await syncDirectory(claimed, 'processing');
          await directory.sync();
        } else {
          deferRecent(info.mtimeMs);
        }
      } catch (error) {
        if (!isMissing(error)) warn(error);
      }
    }
  } catch (error) {
    throw directoryAccessError(error, role);
  } finally {
    await directory.close();
  }
}

async function* claimedFiles(
  processing: string, cutoff: number, deferRecent: (mtimeMs: number) => void, warn: (error: unknown) => void,
): AsyncGenerator<Candidate> {
  const names = await atImportStage('claim', () => readdir(processing).catch(error => {
    throw directoryAccessError(error, 'processing');
  }));
  for (const name of names.sort()) {
    try {
      const route = /^(?:_|([a-zA-Z0-9][a-zA-Z0-9_-]*))\.[a-zA-Z0-9]{6}$/.exec(name);
      if (!route) throw new ImportFailure('invalidClaimDirectory');
      const directory = await privateDirectory(join(processing, name), 'processing');
      const files = await readdir(directory);
      if (!files.length) {
        await rmdir(directory);
        continue;
      }
      if (files.length !== 1) throw new ImportFailure('invalidClaimContents');
      const path = join(directory, files[0]);
      const info = await lstat(path);
      if (info.mtimeMs <= cutoff) yield { path, info, alias: route[1] };
      else deferRecent(info.mtimeMs);
    } catch (error) {
      warn(directoryAccessError(error, 'processing'));
    }
  }
}

async function destination(directory: string, candidate: Candidate, role: 'archive' | 'quarantine', kind = ''): Promise<string> {
  // A private tree and the intake lock exclude other importers. Bound the
  // preserved basename so even a maximum-length input leaves room for a reason.
  const name = [...basename(candidate.path)].slice(0, 45).join('');
  for (;;) {
    const target = join(directory, `${randomUUID()}${kind}-${name}`);
    const available = await lstat(target).then(() => false, error => {
      if (isMissing(error)) return true;
      throw directoryAccessError(error, role);
    });
    if (available) return target;
  }
}

async function finishMove(candidate: Candidate, directory: string, role: 'archive' | 'quarantine'): Promise<void> {
  await syncDirectory(directory, role);
  const claimed = dirname(candidate.path);
  await syncDirectory(claimed, 'processing');
  await rmdir(claimed).catch(error => { throw directoryAccessError(error, 'processing'); });
  await syncDirectory(dirname(claimed), 'processing');
}

async function move(candidate: Candidate, target: string): Promise<void> {
  if (!await unchanged(candidate)) throw new ImportFailure('statementChanged');
  await rename(candidate.path, target);
  await finishMove(candidate, dirname(target), 'archive');
}

const safeQuarantineReasons = new Set(quarantineReasons);

async function quarantine(directory: string, candidate: Candidate, reason: string): Promise<void> {
  await requireWritableDirectory(dirname(candidate.path), 'processing');
  await requireWritableDirectory(directory, 'quarantine');
  const target = await destination(directory, candidate, 'quarantine');
  const note = `${target}.reason.txt`;
  const explanation = await open(note, 'wx', 0o600).catch(error => { throw directoryAccessError(error, 'quarantine'); });
  try {
    try {
      const safeReason = safeQuarantineReasons.has(reason) ? reason : 'Statement was rejected.';
      await explanation.writeFile(`${safeReason}\n`);
      await explanation.sync();
    } finally {
      await explanation.close();
    }
    if (!await unchanged(candidate)) throw new ImportFailure('statementChanged');
    await rename(candidate.path, target);
  } catch (error) {
    await unlink(note);
    throw error;
  }
  await finishMove(candidate, directory, 'quarantine');
}

function dates(rows: ImportRow[]) {
  let earliest: string | undefined;
  let latest: string | undefined;
  for (const { postedDate } of rows) {
    if (!earliest || postedDate < earliest) earliest = postedDate;
    if (!latest || postedDate > latest) latest = postedDate;
  }
  return { earliest, latest };
}

async function prepare(candidate: Candidate, options: Options, blocked: Set<string>): Promise<Job | string> {
  if (candidate.info.isSymbolicLink()) return 'Symbolic links are not accepted.';
  if (!candidate.info.isFile() || candidate.info.nlink !== 1) return 'Expected a standalone regular file.';
  const extension = statementExtension(candidate.path);
  if (!extension || (options.acceptedExtensions && !options.acceptedExtensions.includes(extension))) return 'Unsupported file extension.';
  let contents: Buffer;
  try {
    const copy = await snapshot(candidate);
    if (!copy) throw new ImportFailure('claimedFileChanged');
    contents = copy;
  } catch (error) {
    if (candidate.alias !== undefined) blocked.add(candidate.alias);
    throw error;
  }
  let alias: string;
  try {
    alias = matchStatement(options.routes, candidate.path, contents, extension, candidate.alias, options.acceptReader);
  } catch (error) {
    // Preserve known matcher reasons. Quarantine filters unexpected messages.
    return error instanceof Error ? error.message : 'Statement could not be routed.';
  }
  const { bank, family } = options.routes.get(alias)!;
  try {
    const parsed = await (options.readStatement ?? readStatement)(contents, extension, bank, family);
    return { ...candidate, ...parsed, alias, extension, ...dates(parsed.rows), hash: statementHash(contents) };
  } catch (error) {
    if (error instanceof InvalidStatement) return bank === 'chase' ? 'Invalid Chase statement.' : error.message;
    blocked.add(alias);
    throw error;
  }
}

async function withAccounts<T>(options: ImportOptions, run: (
  context: { root: string; state: string; accounts: Map<string, AccountState>; identities: Map<string, string>; now: Date },
) => Promise<T>): Promise<T> {
  if (!options.routes.size || [...options.routes.keys()].some(alias => !safeAlias.test(alias))) {
    throw new ImportFailure('invalidAliases');
  }
  const now = options.now ?? new Date();
  const root = await atImportStage('intakeRoot', () => createDataRoot(options.dataRoot, options.repository));
  const state = await atImportStage('intakeRoot', () => privateDirectory(join(root, 'state'), 'state'));
  return atImportStage('lock', () => withIntakeLock(state, async () => {
    const accounts = await atImportStage('intakeRoot', () => loadAccounts(state, options.warn));
    const identities = new Map([...options.routes].map(([alias, route]) => [alias,
      createHash('sha256').update(JSON.stringify([options.budgetIdentity, route.actualAccount, route.last4])).digest('hex'),
    ]));
    for (const [alias, identity] of identities) {
      const saved = accounts.get(alias);
      if (saved && saved.identity !== identity) throw new ImportFailure('changedDestination');
    }
    return atImportStage('import', () => run({ root, state, accounts, identities, now }));
  }));
}

function signedAmount(cents: bigint): string {
  const value = (cents < 0n ? -cents : cents).toString().padStart(3, '0');
  return `${cents < 0n ? '-' : '+'}${value.slice(0, -2)}.${value.slice(-2)}`;
}

function reportBalance(options: ImportOptions, job: RoutedStatement, result: ImportResult): void {
  const { alias, extension } = job;
  const check = result.balanceCheck;
  if (check?.difference === 0n) options.report(`${alias}: balance check: matches as of ${check.date}`);
  else if (check) {
    const status = options.showBalanceDifference ? `off by ${signedAmount(check.difference)}` : 'mismatch';
    options.report(`${alias}: balance check: ${status} as of ${check.date}`);
    options.report(`${alias}: to rebase, use --set-starting-balance ${alias} with a fresh statement containing a balance.`);
  } else {
    options.report(`${alias}: balance check: skipped (${extension === '.csv' ? 'CSV has no statement balance' : 'no valid LEDGERBAL'}).`);
  }
}

async function importJob(
  options: ImportOptions, job: RoutedStatement, forced: boolean, previous: AccountState | undefined,
  identity: string, now: Date, save: (checkpoint: AccountState) => Promise<void>,
  resetAll?: StatementImport['resetIfCurrent'],
): Promise<{ result: ImportResult; duplicate: boolean }> {
  const { bank, actualAccount } = options.routes.get(job.alias)!;
  // Archive empty BofA exports and pending-only SoFi exports before seeding an opening balance.
  if ((bank === 'bofa' || job.skippedPending !== undefined) && job.rows.length === 0 && !job.balance) {
    const result = { added: 0, updated: 0 };
    reportBalance(options, job, result);
    return { result, duplicate: false };
  }
  const duplicate = previous?.importedHashes.includes(job.hash) ?? false;
  const result = duplicate && !job.balance ? { added: 0, updated: 0 } :
    await options.importRows(actualAccount, job.rows, {
      balance: job.balance, cutoff: options.cutoff, setStartingBalance: Boolean(job.balance && (forced || !previous && !resetAll)),
      ...(forced && resetAll && { resetIfCurrent: resetAll }),
      skipTransactions: duplicate,
    });
  const check = result.balanceCheck;
  if (!duplicate || check) {
    const latest = dates(job.rows).latest;
    const latestPostedDate = [previous?.latestPostedDate, latest].filter(Boolean).sort().at(-1);
    await save({
      identity, latestPostedDate: duplicate ? previous?.latestPostedDate : latestPostedDate,
      lastRun: duplicate ? previous!.lastRun : now.toISOString(),
      importedHashes: duplicate ? previous!.importedHashes : [...previous?.importedHashes ?? [], job.hash],
      lastBalanceCheck: check ? { date: check.date, status: check.difference === 0n ? 'ok' : 'mismatch' } : previous?.lastBalanceCheck,
    });
  }
  reportBalance(options, job, result);
  return { result, duplicate };
}

async function saveCheckpoint(state: string, accounts: Map<string, AccountState>, alias: string, checkpoint: AccountState) {
  const next = new Map(accounts).set(alias, checkpoint);
  await saveAccounts(state, next);
  accounts.set(alias, checkpoint);
}

export async function runSingleStatement(options: ImportOptions & { setStartingBalance?: string }, job: RoutedStatement): Promise<ImportResult> {
  if (options.setStartingBalance !== undefined && !options.routes.has(options.setStartingBalance)) {
    throw new ImportFailure('unknownResetAlias');
  }
  return withAccounts(options, async ({ state, accounts, identities, now }) => {
    const forced = options.setStartingBalance !== undefined;
    if (forced && (options.setStartingBalance !== job.alias || !job.balance)) {
      throw new ImportFailure('singleBalanceMissing');
    }
    const { result } = await importJob(options, job, forced, accounts.get(job.alias), identities.get(job.alias)!, now,
      checkpoint => saveCheckpoint(state, accounts, job.alias, checkpoint));
    return result;
  });
}

export async function runInbox(options: Options): Promise<boolean> {
  const selected = typeof options.setStartingBalance === 'string' ? [options.setStartingBalance] : options.setStartingBalance ?? [];
  const resetAliases = new Set(selected);
  if (options.setStartingBalanceAll && resetAliases.size) throw new ImportFailure('conflictingResetFlags');
  if (resetAliases.size !== selected.length) throw new ImportFailure('duplicateResetAlias');
  if (selected.some(alias => !options.routes.has(alias))) throw new ImportFailure('unknownResetAlias');
  return withAccounts(options, async ({ root, state, accounts: initialAccounts, identities, now }) => {
    let accounts = initialAccounts;
    const { inbox, processing, archive, rejected, intakeDevice } = await atImportStage('intakeRoot', async () => {
      const inbox = await privateDirectory(join(root, 'inbox'), 'inbox');
      const processing = await privateDirectory(join(inbox, '.processing'), 'processing');
      const archive = await privateDirectory(join(root, 'archive'), 'archive');
      const rejected = await privateDirectory(join(root, 'quarantine'), 'quarantine');
      const intakeDevice = (await stat(processing)).dev;
      if ((await stat(archive)).dev !== intakeDevice || (await stat(rejected)).dev !== intakeDevice) {
        throw new ImportFailure('intakeFilesystems');
      }
      return { inbox, processing, archive, rejected, intakeDevice };
    });
    const jobs: Job[] = [];
    const blocked = new Set<string>();
    let success = true;
    let stateAvailable = true;
    function scanFailed(error: unknown) {
      options.warn(importFailureMessage(error, 'claim'));
      success = false;
    }
    const minimumAgeMs = options.minimumAgeSeconds * 1000;
    const cutoff = now.getTime() - minimumAgeMs;
    let tooNew = 0;
    let newestDeferredMtime = -Infinity;
    function deferRecent(mtimeMs: number) {
      tooNew++;
      newestDeferredMtime = Math.max(newestDeferredMtime, mtimeMs);
    }
    await atImportStage('claim', () => claimInbox(inbox, processing, cutoff, deferRecent, scanFailed));
    for await (const candidate of claimedFiles(processing, cutoff, deferRecent, scanFailed)) {
      try {
        const job = await prepare(candidate, options, blocked);
        if (typeof job === 'string') await quarantine(rejected, candidate, job);
        else jobs.push(job);
      } catch (error) {
        options.warn(importFailureMessage(error, 'claim'));
        success = false;
      }
    }
    jobs.sort((a, b) => (a.earliest ?? '').localeCompare(b.earliest ?? '') || (a.latest ?? '').localeCompare(b.latest ?? ''));
    for (const alias of options.routes.keys()) {
      let files = 0;
      let duplicates = 0;
      let added = 0;
      let updated = 0;
      let skipped = 0;
      let skippedPending: number | undefined;
      const accountJobs = jobs.filter(job => job.alias === alias && !blocked.has(alias) && stateAvailable);
      let forced: Job | undefined;
      if (resetAliases.has(alias) || options.setStartingBalanceAll) {
        for (const job of accountJobs) {
          if (job.balance && (!forced || job.balance.asOf >= forced.balance!.asOf)) forced = job;
        }
        if (forced) {
          // Calculate from the newest ledger snapshot after importing the other files.
          accountJobs.splice(accountJobs.indexOf(forced), 1);
          accountJobs.push(forced);
        } else if (options.setStartingBalanceAll) {
          if (stateAvailable && !blocked.has(alias)) {
            options.report(`${alias}: starting balance: skipped (no statement balance)`);
          }
        } else {
          options.warn(importMessages.resetBalanceMissing);
          success = false;
        }
      }
      let latestPostedDate: string | undefined;
      for (const job of accountJobs) {
        try {
          if (!await unchanged(job)) throw new ImportFailure('claimedFileChanged');
          await requireWritableDirectory(dirname(job.path), 'processing');
          const year = (job.latest ?? now.toISOString()).slice(0, 4);
          const accountArchive = await privateDirectory(join(archive, alias), 'archive');
          const annualArchive = await privateDirectory(join(accountArchive, year), 'archive', true);
          if ((await stat(annualArchive)).dev !== intakeDevice) throw new ImportFailure('archiveFilesystem');
          const { result, duplicate } = await importJob(options, job, job === forced, accounts.get(alias), identities.get(alias)!, now,
            checkpoint => saveCheckpoint(state, accounts, alias, checkpoint).catch(async error => {
              // A directory fsync can fail after rename. Re-read the installed
              // state before another account writes a replacement.
              stateAvailable = false;
              accounts = await loadAccounts(state, options.warn);
              stateAvailable = true;
              throw error;
            }), options.setStartingBalanceAll ? { latestPostedDate } : undefined);
          if (duplicate) duplicates++;
          added += result.added;
          updated += result.updated;
          skipped += Math.max(0, job.rows.length - result.added - result.updated);
          await move(job, await destination(annualArchive, job, 'archive', duplicate ? '-duplicate' : ''));
          if (!duplicate && job.latest && (!latestPostedDate || job.latest > latestPostedDate)) latestPostedDate = job.latest;
          if (job === forced) {
            const outcome = result.startingBalanceReset === 'stale' ? 'skipped (balance older than latest transaction)' : 'reset';
            options.report(`${alias}: starting balance: ${outcome}`);
          }
          if (job.skippedPending !== undefined) skippedPending = (skippedPending ?? 0) + job.skippedPending;
          files++;
        } catch (error) {
          options.warn(importFailureMessage(error, 'import'));
          success = false;
          break;
        }
      }
      const latest = accounts.get(alias)?.latestPostedDate;
      const next = nextExportWindow(latest).from ?? options.cutoff;
      options.report(`${alias}: ${files} files processed (${duplicates} duplicates), ${added} added, ${updated} updated, ${skipped} skipped, latest posted: ${latest ?? 'none'}, next export from: ${next}`);
      if (skippedPending !== undefined) options.report(`${alias}: skipped pending: ${skippedPending}`);
      if (!latest || Date.parse(latest) < Date.parse(now.toISOString().slice(0, 10)) - options.staleDays * 86_400_000) {
        options.warn(`${alias}: account is stale.`);
      }
    }
    if (tooNew) {
      const retryCutoff = (options.now?.getTime() ?? Date.now()) - minimumAgeMs;
      const seconds = Math.max(0, Math.ceil((newestDeferredMtime - retryCutoff) / 1000));
      const files = tooNew === 1 ? '1 file is' : `${tooNew} files are`;
      options.report(`${files} too new to import yet. Run again in ${seconds}s.`);
    }
    return success;
  });
}
