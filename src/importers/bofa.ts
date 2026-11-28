import type { ImportRow } from '../actual.js';
import { readBofaCsv } from './bofa-csv.js';
import { InvalidCsv } from './csv.js';
import { fingerprintIds } from './fingerprint.js';
import { runningStatementBalance, type BalanceRow } from './running-balance.js';
import { InvalidStatement, type StatementReader } from './source-adapter.js';

export const readBofaStatement: StatementReader<ImportRow> = (contents, _extension, family) => {
  let statement: ReturnType<typeof readBofaCsv>;
  try {
    statement = readBofaCsv(new TextDecoder('utf-8', { fatal: true }).decode(contents), family);
  } catch (error) {
    if (error instanceof InvalidCsv) throw new InvalidStatement(error.message);
    if (error instanceof TypeError) throw new InvalidStatement('BofA CSV is not valid UTF-8.');
    throw error;
  }
  const importedId = fingerprintIds('bofa:deposit');
  const balances = new Map<string, BalanceRow[]>();
  let latest: string | undefined;
  const rows = statement.rows.map(({ postedDate, amountMinor, payee, reference, balanceMinor }) => {
    if (reference !== undefined) return { postedDate, amountMinor, payee, imported_id: `bofa:card:${reference}` };
    const sameDay = balances.get(postedDate) ?? [];
    sameDay.push({ amountMinor, balance: balanceMinor ?? '' });
    balances.set(postedDate, sameDay);
    if (!latest || latest < postedDate) latest = postedDate;
    return { postedDate, amountMinor, payee, imported_id: importedId([postedDate, amountMinor, payee]) };
  });
  const { ending, opening } = statement;
  const asOf = ending?.asOf ?? latest;
  const balance = ending && asOf ? { amountMinor: ending.amountMinor, asOf } :
    runningStatementBalance(balances, opening?.amountMinor);
  return { rows, balance };
};
