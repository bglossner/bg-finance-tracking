import { toCents } from './money.js';
import type { StatementBalance } from './source-adapter.js';

export interface BalanceRow {
  balance: string | number;
  amountMinor: number;
}

function suppliedBalance(balance: BalanceRow['balance']): bigint {
  return BigInt(typeof balance === 'number' ? balance : toCents(balance));
}

function dayBalances(rows: BalanceRow[]) {
  let amounts: bigint[];
  try {
    amounts = rows.map(row => suppliedBalance(row.balance));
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

function closeFromOpening(rows: BalanceRow[], opening: bigint): bigint | undefined {
  let balance = opening;
  for (const row of rows) {
    balance += BigInt(row.amountMinor);
    if (row.balance !== '' && suppliedBalance(row.balance) !== balance) return undefined;
  }
  return balance;
}

export function runningStatementBalance(balances: Map<string, BalanceRow[]>, opening?: number): StatementBalance | undefined {
  const dates = [...balances.keys()].sort();
  const asOf = dates.at(-1);
  if (!asOf) return undefined;
  if (opening !== undefined) {
    let closing = BigInt(opening);
    for (const date of dates) {
      const rows = balances.get(date)!;
      const next = closeFromOpening(rows, closing) ?? closeFromOpening([...rows].reverse(), closing);
      if (next === undefined) return undefined;
      closing = next;
    }
    const amountMinor = Number(closing);
    if (Number.isSafeInteger(amountMinor) && balances.get(asOf)!.some(row => row.balance !== ''))
      return { asOf, amountMinor };
    return undefined;
  }
  let closing = new Set<bigint>();
  for (const date of dates) {
    const candidates = dayBalances(balances.get(date)!);
    const connected = candidates.filter(candidate => closing.has(candidate.opening));
    // Earlier posted days can break a tie. If a day cannot connect to the
    // previous close, start from that day's independently possible balances.
    closing = new Set((connected.length ? connected : candidates).map(candidate => candidate.closing));
  }
  if (closing.size === 1) return { asOf, amountMinor: Number([...closing][0]) };
}
