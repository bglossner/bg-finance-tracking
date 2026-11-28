import { createHash } from 'node:crypto';
import type { ImportRow } from '../actual.js';
import { validDate } from '../state/intake-state.js';
import { InvalidCsv, readCsvTable } from './csv.js';
import { sofiCsvColumns } from './sofi-columns.js';
import { toCents } from './money.js';
import { InvalidStatement, type StatementBalance, type StatementReader } from './source-adapter.js';

interface BalanceRow {
  balance: string;
  amountMinor: number;
}

function statementBalance(asOf: string, newest: BalanceRow[]): StatementBalance | undefined {
  if (!newest.length) return undefined;
  let balances: bigint[];
  try {
    balances = newest.map(row => BigInt(toCents(row.balance)));
  } catch {
    return undefined;
  }
  const first = balances[0];
  const last = balances[balances.length - 1];

  // Dates alone cannot order same-day rows. A running balance includes its
  // own transaction, so only use a direction supported by the posted amounts.
  const newestFirst = balances.slice(1).every((balance, i) => balances[i] - balance === BigInt(newest[i].amountMinor));
  const oldestFirst = balances.slice(1).every((balance, i) => balance - balances[i] === BigInt(newest[i + 1].amountMinor));
  if ((newestFirst || oldestFirst) && (first === last || newestFirst !== oldestFirst)) return { asOf, amountMinor: Number(newestFirst ? first : last) };
}

export const readSoFiStatement: StatementReader<ImportRow> = contents => {
  const rows: ImportRow[] = [];
  const occurrences = new Map<string, number>();
  let asOf = '';
  let newest: BalanceRow[] = [];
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
    const payee = description.trim();
    const transactionType = type.trim().toUpperCase();
    if (!validDate(postedDate) || !/^[1-9]/.test(postedDate)) throw new InvalidStatement('SoFi CSV has an invalid posting date.');
    if (!payee || !transactionType) throw new InvalidStatement('SoFi CSV has a missing description or type.');
    let amountMinor: number;
    try {
      amountMinor = toCents(amount);
    } catch {
      throw new InvalidStatement('SoFi CSV has an invalid transaction amount.');
    }
    const key = createHash('sha256').update(JSON.stringify([postedDate, amountMinor, payee, transactionType])).digest('hex');
    const index = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, index);
    rows.push({ postedDate, amountMinor, payee, imported_id: `sofi:${key}:${index}` });
    if (postedDate > asOf) {
      asOf = postedDate;
      newest = [];
    }
    if (postedDate === asOf) newest.push({ balance, amountMinor });
  }
  return { rows, balance: statementBalance(asOf, newest), skippedPending };
};
