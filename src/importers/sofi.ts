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

function dayBalances(rows: BalanceRow[]) {
  let amounts: bigint[];
  try {
    amounts = rows.map(row => BigInt(toCents(row.balance)));
  } catch {
    return [];
  }
  const first = amounts[0];
  const last = amounts.length - 1;
  const possibilities = [];
  // Running balances include their own posted amounts. Try both directions
  // within the day, where the calendar date alone cannot identify the order.
  if (amounts.slice(1).every((balance, i) => amounts[i] - balance === BigInt(rows[i].amountMinor))) {
    possibilities.push({ opening: amounts[last] - BigInt(rows[last].amountMinor), closing: first });
  }
  if (amounts.slice(1).every((balance, i) => balance - amounts[i] === BigInt(rows[i + 1].amountMinor))) {
    possibilities.push({ opening: first - BigInt(rows[0].amountMinor), closing: amounts[last] });
  }
  return possibilities;
}

function statementBalance(balances: Map<string, BalanceRow[]>): StatementBalance | undefined {
  const [asOf, previous] = [...balances.keys()].sort().reverse();
  if (!asOf) return undefined;
  let candidates = dayBalances(balances.get(asOf)!);
  let closing = new Set(candidates.map(candidate => candidate.closing));
  if (closing.size > 1 && previous) {
    const prior = new Set(dayBalances(balances.get(previous)!).map(candidate => candidate.closing));
    // A preceding day's independently determined closing balance can
    // distinguish opposite-signed same-day rows whose deltas fit either order.
    if (prior.size === 1) {
      candidates = candidates.filter(candidate => prior.has(candidate.opening));
      closing = new Set(candidates.map(candidate => candidate.closing));
    }
  }
  if (closing.size === 1) return { asOf, amountMinor: Number([...closing][0]) };
}

export const readSoFiStatement: StatementReader<ImportRow> = contents => {
  const rows: ImportRow[] = [];
  const occurrences = new Map<string, number>();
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
    const key = createHash('sha256').update(JSON.stringify([postedDate, amountMinor, payee, transactionType])).digest('hex');
    const index = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, index);
    rows.push({ postedDate, amountMinor, payee, imported_id: `sofi:${key}:${index}` });
    const sameDay = balances.get(postedDate) ?? [];
    sameDay.push({ balance, amountMinor });
    balances.set(postedDate, sameDay);
  }
  return { rows, balance: statementBalance(balances), skippedPending };
};
