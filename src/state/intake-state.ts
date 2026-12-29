import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ImportFailure, importNotices } from '../import-diagnostics.js';
import { nextExportWindow } from './export-window.js';

export interface AccountState {
  identity: string;
  latestPostedDate?: string;
  lastRun: string;
  importedHashes: string[];
  lastBalanceCheck?: { status: 'ok' | 'mismatch'; date: string };
}

export function validDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    nextExportWindow(value);
    return true;
  } catch {
    return false;
  }
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

const directoryReasons = {
  intake: 'intakeDirectory', inbox: 'inboxDirectory', 'alias folder': 'aliasDirectory',
  processing: 'processingDirectory', archive: 'archiveDirectory', quarantine: 'quarantineDirectory',
  state: 'stateDirectory',
} as const;
type IntakeDirectoryRole = keyof typeof directoryReasons;

export class IntakeDirectoryError extends ImportFailure {
  constructor(role: IntakeDirectoryRole) {
    super(directoryReasons[role]);
  }
}

export function directoryAccessError(error: unknown, role: IntakeDirectoryRole): unknown {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOTDIR' || code === 'ELOOP') {
    return new IntakeDirectoryError(role);
  }
  return error;
}

export function requirePrivateDirectory(info: Stats, role: IntakeDirectoryRole, writable = false): void {
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) ||
      (writable && (info.mode & 0o700) !== 0o700)) {
    throw new IntakeDirectoryError(role);
  }
}

export async function requireWritableDirectory(path: string, role: IntakeDirectoryRole): Promise<void> {
  const info = await lstat(path).catch(error => { throw directoryAccessError(error, role); });
  requirePrivateDirectory(info, role, true);
}

export async function privateDirectory(path: string, role: IntakeDirectoryRole = 'intake', writable = false): Promise<string> {
  try {
    await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    requirePrivateDirectory(await lstat(path), role, writable);
    if (await realpath(path) !== path) throw new IntakeDirectoryError(role);
  } catch (error) {
    throw directoryAccessError(error, role);
  }
  return path;
}

export async function createDataRoot(path: string, repository: string): Promise<string> {
  if (!isAbsolute(path) || resolve(path) !== path || await realpath(dirname(path)) !== dirname(path)) {
    throw new ImportFailure('canonicalDataRoot');
  }
  const offset = relative(repository, path);
  if (!offset || (!offset.startsWith('../') && offset !== '..' && !isAbsolute(offset))) {
    throw new ImportFailure('separateDataRoot');
  }
  return privateDirectory(path);
}

export async function syncDirectory(path: string, role?: IntakeDirectoryRole): Promise<void> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw role === undefined ? error : directoryAccessError(error, role);
  }
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await unlink(temporary).catch(error => { if (!isMissing(error)) throw error; });
  }
}

export async function withIntakeLock<T>(state: string, run: () => Promise<T>): Promise<T> {
  // flock locks the inherited open file description. The parent keeps it open
  // for the entire run, even if PID files survive a crash or Docker reuses a PID.
  const guard = await open(state, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(error => {
    throw directoryAccessError(error, 'state');
  });
  const pidFile = join(state, 'import.lock');
  let pidWritten = false;
  let failed = false;
  try {
    const lock = spawnSync('flock', ['--nonblock', '--conflict-exit-code', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', guard.fd],
    });
    if (lock.status === 75) throw new ImportFailure('lockHeld');
    if (lock.status !== 0) throw new ImportFailure('lockUnavailable');
    // Once the kernel lock is held, any old PID record is stale. This check
    // works across PID namespaces and does not signal or probe another process.
    const previous = await lstat(pidFile).catch(error => {
      if (!isMissing(error)) throw directoryAccessError(error, 'state');
    });
    if (previous && !previous.isFile()) throw new ImportFailure('invalidLockRecord');
    await atomicWrite(pidFile, `${process.pid}\n`).catch(error => { throw directoryAccessError(error, 'state'); });
    pidWritten = true;
    return await run();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      if (pidWritten) await unlink(pidFile);
    } catch (error) {
      if (!failed) {
        failed = true;
        throw directoryAccessError(error, 'state');
      }
    } finally {
      try {
        await guard.close();
      } catch (error) {
        if (!failed) throw directoryAccessError(error, 'state');
      }
    }
  }
}

function accountState(value: unknown): value is AccountState {
  if (!value || typeof value !== 'object') return false;
  const { identity, latestPostedDate, lastRun, importedHashes, lastBalanceCheck } = value as Partial<AccountState>;
  return typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity) && (latestPostedDate === undefined || validDate(latestPostedDate)) &&
    typeof lastRun === 'string' && Number.isFinite(Date.parse(lastRun)) &&
    Array.isArray(importedHashes) && importedHashes.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) &&
    (lastBalanceCheck === undefined || (lastBalanceCheck !== null && typeof lastBalanceCheck === 'object' &&
      Object.keys(lastBalanceCheck).length === 2 && validDate(lastBalanceCheck.date) &&
      (lastBalanceCheck.status === 'ok' || lastBalanceCheck.status === 'mismatch')));
}

export async function loadAccounts(directory: string, warn: (message: string) => void): Promise<Map<string, AccountState>> {
  const path = join(directory, 'accounts.json');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (!isMissing(error)) throw directoryAccessError(error, 'state');
  });
  if (!file) return new Map();
  let contents: string;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
      throw new ImportFailure('privateStateFile');
    }
    contents = await file.readFile('utf8');
  } finally {
    await file.close();
  }
  try {
    const value: unknown = JSON.parse(contents);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const entries = Object.entries(value);
    if (!entries.every((entry): entry is [string, AccountState] => accountState(entry[1]))) throw new Error();
    return new Map(entries);
  } catch {
    await rename(path, join(directory, `accounts.corrupt-${randomUUID()}.json`));
    await syncDirectory(directory, 'state');
    warn(importNotices.corruptState);
    return new Map();
  }
}

export async function saveAccounts(directory: string, accounts: Map<string, AccountState>): Promise<void> {
  await atomicWrite(join(directory, 'accounts.json'), `${JSON.stringify(Object.fromEntries(accounts), null, 2)}\n`).catch(error => {
    throw directoryAccessError(error, 'state');
  });
}
