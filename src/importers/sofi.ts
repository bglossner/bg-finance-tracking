import type { ImportRow } from '../actual.js';
import { validDate } from '../state/intake-state.js';
import { InvalidCsv, readCsvTable } from './csv.js';
import { fingerprintIds } from './fingerprint.js';
import { runningStatementBalance, type BalanceRow } from './running-balance.js';
import { sofiCsvColumns } from './sofi-columns.js';
import { toCents } from './money.js';
import { InvalidStatement, type StatementReader } from './source-adapter.js';

export const readSoFiStatement: StatementReader<ImportRow> = contents => {
  const rows: ImportRow[] = [];
  const importedId = fingerprintIds('sofi');
  const balances = new Map<string, BalanceRow[]>();
  let skippedPending = 0;
  let table: string[][];
  try {
    table = readCsvTable(new TextDecoder('utf-8', { fatal: true }).decode(contents), sofiCsvColumns);
  } catch (error) {
    if (error instanceof InvalidCsv) throw new InvalidStatement(error.message);
    if (error instanceof TypeError) throw new InvalidStatement('SoFi CSV is not valid UTF-8.');
    throw error;
  }
  for (const [date, description, type, amount, balance, status] of table) {
    // Posted is the only final status in the capture. In Progress, Pending
    // and unfamiliar statuses never contribute to imports or balance checks.
    if (status.trim().toLowerCase() !== 'posted') {
      skippedPending++;
      continue;
    }
    const postedDate = date.trim();
    const payee = description.trim().replace(/\r\n?/g, '\n');
    const transactionType = type.trim().toUpperCase();
    if (!validDate(postedDate) || !/^[1-9]/.test(postedDate)) throw new InvalidStatement('SoFi CSV has an invalid posting date.');
    if (!payee || !transactionType) throw new InvalidStatement('SoFi CSV has a missing description or type.');
    let amountMinor: number;
    try {
      amountMinor = toCents(amount);
    } catch {
      throw new InvalidStatement('SoFi CSV has an invalid transaction amount.');
    }
    rows.push({ postedDate, amountMinor, payee, imported_id: importedId([postedDate, amountMinor, payee, transactionType]) });
    const sameDay = balances.get(postedDate) ?? [];
    sameDay.push({ balance, amountMinor });
    balances.set(postedDate, sameDay);
  }
  return { rows, balance: runningStatementBalance(balances), skippedPending };
};
