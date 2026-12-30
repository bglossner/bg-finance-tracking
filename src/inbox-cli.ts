import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { ImportFailure, importFailureMessage, importMessages, importNotices, knownImportFailures } from './import-diagnostics.js';
import { runInbox } from './inbox.js';
import { parseAccounts } from './importers/reader-registry.js';
import { quietActual, statementSettings } from './statement-config.js';

function integerSetting(key: 'BGFIN_MIN_FILE_AGE_SECONDS' | 'BGFIN_STALE_DAYS', fallback: number): number {
  const value = process.env[key];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ImportFailure(key === 'BGFIN_MIN_FILE_AGE_SECONDS' ? 'invalidMinimumAge' : 'invalidStaleDays');
  }
  return Number(value);
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      'qfx-only': { type: 'boolean' },
      'qfx-or-bank-csv': { type: 'boolean' },
      'set-starting-balance': { type: 'string', multiple: true },
      'set-starting-balance-all': { type: 'boolean' },
    } }));
  } catch {
    throw new ImportFailure('usage');
  }
  const contents = await readFile(process.env.BGFIN_ACCOUNTS_FILE ?? 'config/accounts.json', 'utf8').catch(() => {
    throw new ImportFailure('readAccounts');
  });
  const options = await statementSettings(process.env, parseAccounts(contents));
  const report = console.log.bind(console);
  const printWarning = console.error.bind(console);
  let reportedFailure = false;
  const warn = (message: string) => {
    if (message === importNotices.corruptState || /^[A-Za-z0-9_-]+: account is stale\.$/.test(message)) {
      printWarning(message);
      return;
    }
    reportedFailure = true;
    printWarning(knownImportFailures.has(message) ? message : importMessages.import);
  };
  const complete = await quietActual(() => runInbox({
    ...options, report, warn, setStartingBalance: values['set-starting-balance'],
    setStartingBalanceAll: values['set-starting-balance-all'],
    showBalanceDifference: process.stdout.isTTY,
    acceptedExtensions: values['qfx-only'] ? ['.qfx'] : values['qfx-or-bank-csv'] ? ['.qfx', '.csv'] : undefined,
    acceptReader: values['qfx-or-bank-csv'] ? (bank, extension) => bank !== 'chase' || extension !== '.csv' : undefined,
    minimumAgeSeconds: integerSetting('BGFIN_MIN_FILE_AGE_SECONDS', 10),
    staleDays: integerSetting('BGFIN_STALE_DAYS', 10),
  }));
  if (!complete) {
    if (!reportedFailure) printWarning(importMessages.import);
    process.exitCode = 1;
  }
}

process.umask(0o077);
try {
  await main();
} catch (error) {
  console.error(importFailureMessage(error, 'config'));
  process.exitCode = 1;
}
