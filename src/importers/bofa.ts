import type { ImportRow } from '../actual.js';
import { bofaCardIds, readBofaCsv } from './bofa-csv.js';
import { InvalidCsv } from './csv.js';
import { fingerprintIds } from './fingerprint.js';
import { runningStatementBalance, type BalanceRow } from './running-balance.js';
import { InvalidStatement, type StatementReader } from './source-adapter.js';

export const readBofaStatement: StatementReader<ImportRow> = async (contents, _extension, family) => {
  let statement: ReturnType<typeof readBofaCsv>;
  try {
    statement = readBofaCsv(new TextDecoder('utf-8', { fatal: true }).decode(contents), family);
  } catch (error) {
    if (error instanceof InvalidCsv) throw new InvalidStatement(error.message);
    if (error instanceof TypeError) throw new InvalidStatement('BofA CSV is not valid UTF-8.');
    throw error;
  }
  const cardId = bofaCardIds();
  const depositId = fingerprintIds('bofa:deposit');
  const balances = new Map<string, BalanceRow[]>();
  let latest: string | undefined;
  const rows: ImportRow[] = [];
  for (const row of statement.rows) {
    const { postedDate, amountMinor, payee, balanceMinor } = row;
    if (row.reference !== undefined) {
      rows.push({ postedDate, amountMinor, payee, imported_id: await cardId(row) });
      continue;
    }
    const sameDay = balances.get(postedDate) ?? [];
    sameDay.push({ amountMinor, balance: balanceMinor ?? '' });
    balances.set(postedDate, sameDay);
    if (!latest || latest < postedDate) latest = postedDate;
    rows.push({ postedDate, amountMinor, payee, imported_id: depositId([postedDate, amountMinor, payee]) });
  }
  const { ending, opening } = statement;
  const asOf = ending?.asOf ?? latest;
  const balance = ending && asOf ? { amountMinor: ending.amountMinor, asOf } :
    runningStatementBalance(balances, opening?.amountMinor);
  return { rows, balance };
};
