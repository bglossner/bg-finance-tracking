import { randomUUID } from 'node:crypto';
import type * as Actual from '@actual-app/api';
import { atImportStage, ImportFailure } from './import-diagnostics.js';
import type { NormalizedTransaction, StatementBalance } from './importers/source-adapter.js';

type ActualApi = Pick<typeof Actual,
  'init' | 'downloadBudget' | 'getAccounts' | 'importTransactions' | 'sync' | 'shutdown'>;
type StatementApi = ActualApi & Pick<typeof Actual,
  'getTransactions' | 'getAccountBalance' | 'getPayees' | 'createPayee' | 'getCategories'>;
type ActualClient = Awaited<ReturnType<ActualApi['init']>>;

const startingBalanceId = 'bgfin:starting-balance';

export interface StatementImport {
  balance?: StatementBalance;
  cutoff: string;
  setStartingBalance: boolean;
  resetIfCurrent?: { latestPostedDate?: string };
  skipTransactions: boolean;
}

export interface ImportResult {
  added: number;
  updated: number;
  balanceCheck?: { date: string; difference: bigint };
  startingBalanceReset?: 'reset' | 'stale';
}

export class StartingBalanceError extends ImportFailure {}

interface ImportConnection {
  serverURL: string;
  password: string;
  dataDir: string;
  syncId: string;
  e2ePassword?: string;
}

type ImportConfig = ImportConnection & ({ accountId: string } | { accountReference: string });

export function readImportConfig(env: NodeJS.ProcessEnv, alias: string): ImportConnection & { accountId: string } {
  let accounts: unknown;
  try {
    accounts = JSON.parse(env.ACTUAL_ACCOUNTS ?? '');
  } catch {
    throw new Error('Set ACTUAL_ACCOUNTS to a JSON object mapping aliases to account IDs.');
  }
  const accountId = accounts && typeof accounts === 'object' && !Array.isArray(accounts) &&
    Object.hasOwn(accounts, alias) ? (accounts as Record<string, unknown>)[alias] : undefined;
  if (typeof accountId !== 'string' || !accountId.trim()) throw new Error('Unknown account alias.');

  return { ...readConnection(env), accountId };
}

export function readStatementImportConfig(env: NodeJS.ProcessEnv, accountReference: string): ImportConfig {
  return { ...readConnection(env), accountReference };
}

function readConnection(env: NodeJS.ProcessEnv): ImportConnection {
  const missing = {
    ACTUAL_SERVER_URL: 'missingServerUrl', ACTUAL_SERVER_PASSWORD: 'missingServerPassword',
    ACTUAL_CACHE_DIR: 'missingCacheDirectory', ACTUAL_BUDGET_SYNC_ID: 'missingBudgetSyncId',
  } as const;
  function required(key: keyof typeof missing): string {
    const value = env[key];
    if (!value?.trim()) throw new ImportFailure(missing[key]);
    return value;
  }

  return {
    serverURL: required('ACTUAL_SERVER_URL'),
    password: required('ACTUAL_SERVER_PASSWORD'),
    dataDir: required('ACTUAL_CACHE_DIR'),
    syncId: required('ACTUAL_BUDGET_SYNC_ID'),
    e2ePassword: env.ACTUAL_E2E_PASSWORD || undefined,
  };
}

export type ImportRow = NormalizedTransaction & {
  readonly payee?: string;
  readonly bofaCardIdentity?: { readonly referenceId: string; readonly contentId: string };
};

export function parseImportRows(contents: string): ImportRow[] {
  let rows: unknown;
  try {
    rows = JSON.parse(contents);
  } catch {
    throw new Error('Input must be valid JSON.');
  }
  if (!Array.isArray(rows)) throw new Error('Input must be an array of transactions.');

  const ids = new Set<string>();
  return rows.map((row: unknown, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Transaction ${index + 1} must be an object.`);
    }
    const { amountMinor, postedDate, imported_id, payee } = row as Record<string, unknown>;
    if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) ||
        typeof postedDate !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(postedDate) ||
        !Number.isFinite(Date.parse(postedDate)) ||
        new Date(postedDate).toISOString().slice(0, 10) !== postedDate ||
        typeof imported_id !== 'string' || !imported_id.trim() || imported_id === startingBalanceId || ids.has(imported_id) ||
        (payee !== undefined && typeof payee !== 'string')) {
      throw new Error(`Transaction ${index + 1} has an invalid amount, date, source ID or payee.`);
    }
    ids.add(imported_id);
    return { amountMinor, postedDate, imported_id, payee };
  });
}

interface AccountTransaction {
  id: string;
  date: string;
  amount: number;
  imported_id?: string | null;
  imported_payee?: string | null;
  starting_balance_flag?: boolean | null;
  is_parent?: boolean;
  is_child?: boolean;
  transfer_id?: string | null;
  subtransactions?: AccountTransaction[];
}

function actualTransaction(accountId: string, row: ImportRow, imported_id = row.imported_id) {
  return { account: accountId, amount: row.amountMinor, date: row.postedDate, imported_id, payee_name: row.payee };
}

async function resolveBofaCardIds(
  api: ActualApi, accountId: string, rows: ImportRow[], transactions: AccountTransaction[],
): Promise<ImportRow[]> {
  const groups = new Map<string, { row: ImportRow; contentId: string }[]>();
  for (const row of rows) {
    if (!row.bofaCardIdentity) continue;
    const { referenceId, contentId } = row.bofaCardIdentity;
    const entries = groups.get(referenceId) ?? [];
    entries.push({ row, contentId });
    groups.set(referenceId, entries);
  }
  if (!groups.size) return rows;

  const saved = new Map<string, AccountTransaction>();
  const duplicatedIds = new Set<string>();
  for (const transaction of transactions.flatMap(row => [row, ...row.subtransactions ?? []])) {
    const id = transaction.imported_id;
    if (!id) continue;
    const previous = saved.get(id);
    if (previous && previous.id !== transaction.id) duplicatedIds.add(id);
    saved.set(id, transaction);
  }
  const assigned = new Map<ImportRow, string>();
  const checks: { referenceId: string; payee: string | null | undefined; pending: { row: ImportRow; contentId: string }[];
    candidates: ImportRow[] }[] = [];
  const previewRows: { row: ImportRow; referenceId: string }[] = [];
  for (const [referenceId, entries] of groups) {
    if (duplicatedIds.has(referenceId) || entries.some(({ contentId }) => duplicatedIds.has(contentId))) {
      throw new ImportFailure('ambiguousBofaCardReference');
    }
    const pending = entries.filter(({ row, contentId }) => {
      if (!saved.has(contentId)) return true;
      assigned.set(row, contentId);
      return false;
    });
    const primary = saved.get(referenceId);
    if (!primary || !pending.length) continue;
    const candidates = pending.filter(({ row }) => row.postedDate === primary.date && row.amountMinor === primary.amount)
      .map(({ row }) => row);
    if (!candidates.length) throw new ImportFailure('ambiguousBofaCardReference');
    checks.push({ referenceId, payee: primary.imported_payee, pending, candidates });
    if (primary.imported_payee) for (const row of candidates) previewRows.push({ row, referenceId });
  }

  // Actual stores a normalized imported payee. Compare its read-only preview
  // rather than approximating its case and punctuation rules.
  const normalizedPayees = new Map<ImportRow, string | null | undefined>();
  if (previewRows.length) {
    const preview = await api.importTransactions(accountId, previewRows.map(({ row, referenceId }) =>
      actualTransaction(accountId, row, referenceId)), { dryRun: true });
    if (preview.errors.length || preview.updatedPreview.length !== previewRows.length) {
      throw new ImportFailure('ambiguousBofaCardReference');
    }
    for (const [index, { row, referenceId }] of previewRows.entries()) {
      const candidate = preview.updatedPreview[index].transaction;
      if (candidate.imported_id !== referenceId || candidate.date !== row.postedDate || candidate.amount !== row.amountMinor) {
        throw new ImportFailure('ambiguousBofaCardReference');
      }
      normalizedPayees.set(row, candidate.imported_payee);
    }
  }
  for (const { referenceId, payee, pending, candidates } of checks) {
    const matches = candidates.filter(row => !payee || normalizedPayees.get(row) === payee);
    if (matches.length !== 1) throw new ImportFailure('ambiguousBofaCardReference');
    for (const { row, contentId } of pending) {
      assigned.set(row, row === matches[0] ? referenceId : contentId);
    }
  }
  return rows.map(row => ({ ...row, imported_id: assigned.get(row) ?? row.imported_id }));
}

function isStartingBalance(row: AccountTransaction): boolean {
  return Boolean(row.starting_balance_flag || row.imported_id === startingBalanceId);
}

function balanceCoversLatest(balanceDate: string, transactions: AccountTransaction[], latestPostedDate: string): boolean {
  return latestPostedDate <= balanceDate && transactions.every(row => isStartingBalance(row) ||
    [row, ...row.subtransactions ?? []].every(tx => isStartingBalance(tx) || tx.date <= balanceDate));
}

function startingTransaction(transactions: AccountTransaction[]): AccountTransaction | undefined {
  const candidates = transactions.flatMap(row => [row, ...row.subtransactions ?? []])
    .filter(isStartingBalance);
  if (candidates.length > 1 ||
      candidates.some(row => row.is_parent || row.is_child || row.subtransactions?.length || row.transfer_id)) {
    throw new StartingBalanceError('ambiguousBalance');
  }
  return candidates[0];
}

async function accountTransactions(api: StatementApi, accountId: string): Promise<AccountTransaction[]> {
  // Actual treats empty bounds as unbounded and returns grouped splits.
  return api.getTransactions(accountId, '', '');
}

async function balanceThrough(api: StatementApi, accountId: string, date: string): Promise<bigint> {
  const [year, month, day] = date.split('-').map(Number);
  // Actual converts Date back to the local calendar day in its inclusive query.
  const balance = await api.getAccountBalance(accountId, new Date(year, month - 1, day, 12));
  if (!Number.isSafeInteger(balance)) throw new ImportFailure('actualBalanceRange');
  return BigInt(balance);
}

function openingDate(cutoff: string, asOf: string, transactionDates: string[]): string {
  // Include the statement date for statements with no activity through that day.
  const earliest = transactionDates.reduce((day, date) => date < day ? date : day, cutoff < asOf ? cutoff : asOf);
  const date = new Date(Date.parse(earliest) - 86_400_000).toISOString().slice(0, 10);
  if (date < '1995-01-01') {
    throw new StartingBalanceError('unsupportedOpeningDate');
  }
  return date;
}

async function setOpeningTransaction(
  api: StatementApi, client: ActualClient, accountId: string, offbudget: boolean | undefined, balance: StatementBalance, cutoff: string,
  latestPostedDate?: string,
): Promise<boolean> {
  const transactions = await accountTransactions(api, accountId);
  if (latestPostedDate !== undefined && !balanceCoversLatest(balance.asOf, transactions, latestPostedDate)) return false;
  const opening = startingTransaction(transactions);
  const through = await balanceThrough(api, accountId, balance.asOf);
  if (opening && !Number.isSafeInteger(opening.amount)) throw new ImportFailure('actualOpeningRange');
  const previous = opening && opening.date <= balance.asOf ? BigInt(opening.amount) : 0n;
  const amount = Number(BigInt(balance.amountMinor) - through + previous);
  if (!Number.isSafeInteger(amount)) throw new ImportFailure('startingBalanceRange');

  const date = openingDate(cutoff, balance.asOf, transactions.filter(row => row.id !== opening?.id).map(row => row.date));
  const fields = { amount, date, imported_id: startingBalanceId, starting_balance_flag: true };
  if (opening) {
    if (opening.amount !== amount || opening.date !== date || opening.imported_id !== startingBalanceId || !opening.starting_balance_flag) {
      await client.send('transactions-batch-update', { updated: [{ id: opening.id, ...fields }], runTransfers: false });
    }
  } else {
    const income = offbudget ? [] : (await api.getCategories()).filter(category => category.is_income);
    const category = income.find(category => category.name.toLowerCase() === 'starting balances') ?? income[0];
    const existingPayee = (await api.getPayees()).find(payee => !payee.transfer_acct && payee.name.toLowerCase() === 'starting balance');
    const payee = existingPayee?.id ?? await api.createPayee({ name: 'Starting Balance' });
    // The pinned Actual batch handler posts through the normal sync model.
    // Unlike addTransactions it skips budget rules, which can split or retag the opening.
    await client.send('transactions-batch-update', {
      added: [{ id: randomUUID(), ...fields, account: accountId, payee, category: category?.id ?? null, cleared: true }],
      runTransfers: false,
    });
  }
  return true;
}

export function importIntoActual(api: ActualApi, config: ImportConfig, rows: ImportRow[]): Promise<ImportResult>;
export function importIntoActual(api: StatementApi, config: ImportConfig, rows: ImportRow[], statement: StatementImport): Promise<ImportResult>;
export async function importIntoActual(
  api: ActualApi | StatementApi, config: ImportConfig, rows: ImportRow[], statement?: StatementImport,
): Promise<ImportResult> {
  const { serverURL, password, dataDir, syncId, e2ePassword } = config;
  const client = await atImportStage('budgetConnection', () => api.init({ serverURL, password, dataDir, verbose: false }));
  let failed = false;
  try {
    const { id: accountId, offbudget } = await atImportStage('budgetConnection', async () => {
      await api.downloadBudget(syncId, { password: e2ePassword });
      const accounts = await api.getAccounts();
      const matches = accounts.filter(account => !account.closed && ('accountId' in config
        ? account.id === config.accountId
        : account.id === config.accountReference || account.name === config.accountReference));
      if (matches.length !== 1) throw new ImportFailure('accountResolution');
      return matches[0];
    });
    const statementApi = api as StatementApi;
    let resolvedRows = rows;
    let setStartingBalance = Boolean(statement?.setStartingBalance);
    let startingBalanceReset: ImportResult['startingBalanceReset'];
    let latestPostedDate = statement?.resetIfCurrent?.latestPostedDate ?? '';
    if (statement && (!statement.skipTransactions && rows.length || setStartingBalance)) {
      // Actual's fuzzy matching can take a native opening transaction with
      // no imported ID for a posted row of the same amount and nearby date.
      const transactions = await accountTransactions(statementApi, accountId);
      if (!statement.skipTransactions) resolvedRows = await resolveBofaCardIds(api, accountId, rows, transactions);
      if (setStartingBalance && statement.balance && statement.resetIfCurrent) {
        if (!statement.skipTransactions) {
          for (const row of rows) if (row.postedDate > latestPostedDate) latestPostedDate = row.postedDate;
        }
        setStartingBalance = balanceCoversLatest(statement.balance.asOf, transactions, latestPostedDate);
        startingBalanceReset = setStartingBalance ? 'reset' : 'stale';
      }
      if (!statement.skipTransactions && rows.length || setStartingBalance) {
        const opening = startingTransaction(transactions);
        if (setStartingBalance && statement.balance) {
          const dates = transactions.filter(row => row.id !== opening?.id).map(row => row.date);
          if (!statement.skipTransactions) for (const row of rows) dates.push(row.postedDate);
          openingDate(statement.cutoff, statement.balance.asOf, dates);
        }
        if (opening && !opening.imported_id) {
          await client.send('transactions-batch-update', {
            updated: [{ id: opening.id, imported_id: startingBalanceId }], runTransfers: false,
          });
        }
      }
    }
    const result = statement?.skipTransactions ? { added: [], updated: [], errors: [] } :
      await api.importTransactions(accountId, resolvedRows.map(row => actualTransaction(accountId, row)));
    if (result.errors.length) throw new ImportFailure('actualRejected');
    if (statement?.balance && setStartingBalance) {
      const applied = await setOpeningTransaction(statementApi, client, accountId, offbudget, statement.balance, statement.cutoff,
        statement.resetIfCurrent ? latestPostedDate : undefined);
      if (!applied) startingBalanceReset = 'stale';
    }
    await api.sync();
    const counts = { added: result.added.length, updated: result.updated.length, ...(startingBalanceReset && { startingBalanceReset }) };
    if (statement?.balance) {
      const { asOf: date, amountMinor } = statement.balance;
      const difference = await balanceThrough(statementApi, accountId, date) - BigInt(amountMinor);
      return { ...counts, balanceCheck: { date, difference } };
    }
    return counts;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await api.shutdown();
    } catch (error) {
      if (!failed) throw error;
    }
  }
}
