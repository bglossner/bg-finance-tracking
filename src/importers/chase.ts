import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseImportRows, type ImportRow } from '../actual.js';
import { toCents } from './money.js';
import { isTargetFitId, isTargetQfx } from './target-qfx.js';
import { parseActualFile } from './actual-file-parser.js';
import { InvalidStatement, type StatementBalance, type StatementReader } from './source-adapter.js';

// Actual's parser returns transactions only. Validate the statement envelope
// before reading routing or ledger metadata from its response.
function ofxStatement(contents: Buffer) {
  const text = contents.toString('latin1');
  const identifiers = [...text.matchAll(/<ACCTID\s*>([^<]*)/gi)];
  const responses = [...text.matchAll(/<(?:STMTRS|CCSTMTRS)\s*>/g)];
  const bank = text.match(/<BANKMSGSRSV1\s*>\s*<STMTTRNRS\s*>(?:(?!<\/?STMTTRNRS)[^])*?<STMTRS\s*>([^]*?)<\/STMTRS\s*>/d);
  const card = text.match(/<CREDITCARDMSGSRSV1\s*>\s*<CCSTMTTRNRS\s*>(?:(?!<\/?CCSTMTTRNRS)[^])*?<CCSTMTRS\s*>([^]*?)<\/CCSTMTRS\s*>/d);
  const account = bank?.[1].match(/^\s*<CURDEF\s*>USD\s*(?:<\/CURDEF\s*>)?\s*<BANKACCTFROM\s*>([^]*?)<\/BANKACCTFROM\s*>/) ??
    card?.[1].match(/^\s*<CURDEF\s*>USD\s*(?:<\/CURDEF\s*>)?\s*<CCACCTFROM\s*>([^]*?)<\/CCACCTFROM\s*>/);
  const identifier = identifiers[0]?.[1]?.trim();
  if (!account || identifiers.length > 1 || responses.length !== 1 ||
      [...text.matchAll(/<CURDEF\s*>/gi)].length !== 1 || /<CURRENCY\s*>/i.test(text) ||
      [...text.matchAll(/<(?:BANKACCTFROM|CCACCTFROM)\s*>/gi)].length !== 1 ||
      [...text.matchAll(/<(?:BANKMSGSRSV1|CREDITCARDMSGSRSV1)\s*>/gi)].length !== 1 ||
      (identifiers.length === 1 && !/<ACCTID\s*>/.test(account[1])) ||
      /<(?!\/?(?:BANKID|BRANCHID|ACCTID|ACCTTYPE|ACCTKEY)\s*>)/.test(account[1]) ||
      /<!--|<!\[CDATA\[|<INVSTMTMSGSRSV1/i.test(text)) {
    throw new Error('Expected a single checking or card account in the statement.');
  }
  const last4 = identifier && /^(?:[0-9Xx*]+-|[0-9Xx*]*)(\d{4})$/.exec(identifier)?.[1];
  if (identifier && !last4) throw new Error('Invalid statement account identifier.');
  const response = (bank ?? card)!;
  const afterAccount = response.indices![1]![0] + account[0].length;
  return { last4: last4 || undefined, card: Boolean(card), response: response[1], text, afterAccount, end: response.indices![1]![1] };
}

export function ofxAccountSuffix(contents: Buffer): string | undefined {
  return ofxStatement(contents).last4;
}

export function ofxRouting(contents: Buffer) {
  const statement = ofxStatement(contents);
  return { last4: statement.last4, bank: isTargetQfx(statement.text) ? 'target' as const : 'chase' as const };
}

function balanceDate(raw: string): string | undefined {
  const match = /^([1-9]\d{3})(\d{2})(\d{2})(?:([01]\d|2[0-3])([0-5]\d)([0-5]\d|60)(?:\.\d{1,3})?(?:\s*\[([+-]?\d{1,2}(?:\.\d{1,2})?)(?::[A-Za-z]{1,5})?\])?)?$/.exec(raw.trim());
  if (!match || (match[7] && Math.abs(Number(match[7])) > 12)) return undefined;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  if (Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date) return date;
}

function ledgerOffset(statement: ReturnType<typeof ofxStatement>): number {
  // In both response types LEDGERBAL follows the account and optional posted
  // and pending transaction lists.
  const prefix = /^\s*(?:<BANKTRANLIST\s*>[^]*?<\/BANKTRANLIST\s*>\s*)?(?:<BANKTRANLISTP\s*>[^]*?<\/BANKTRANLISTP\s*>\s*)?/
    .exec(statement.text.slice(statement.afterAccount))![0];
  return statement.afterAccount + prefix.length;
}

export function readStatementBalance(contents: Buffer, extension: string): StatementBalance | undefined {
  if (extension === '.csv') return undefined;
  const statement = ofxStatement(contents);
  if ([...statement.response.matchAll(/<LEDGERBAL\s*>/g)].length !== 1) return undefined;
  const fields = /^<LEDGERBAL\s*>\s*<BALAMT\s*>([^<]*)(?:<\/BALAMT\s*>)?\s*<DTASOF\s*>([^<]*)(?:<\/DTASOF\s*>)?\s*<\/LEDGERBAL\s*>/
    .exec(statement.text.slice(ledgerOffset(statement)));
  if (!fields) return undefined;
  const date = balanceDate(fields[2]);
  if (!date) return undefined;
  try {
    // Keep OFX decimal commas and extra precision consisting of zeros exact.
    const raw = fields[1].trim();
    const parts = /^([+-]?)(\d*)(?:[.,](\d*))?$/.exec(raw);
    if (raw.length > 32 || !parts || !(parts[2] || parts[3]) || /[1-9]/.test(parts[3]?.slice(2) ?? '')) return undefined;
    const cents = toCents(`${parts[1]}${parts[2] || '0'}.${(parts[3] ?? '').padEnd(2, '0').slice(0, 2)}`);
    // Chase card exports can express debt as a positive balance owed.
    return { asOf: date, amountMinor: statement.card && cents > 0 && !isTargetQfx(statement.text) ? -cents : cents };
  } catch {
    return undefined;
  }
}

function transactionParserInput(contents: Buffer): Buffer {
  const statement = ofxStatement(contents);
  const offset = ledgerOffset(statement);
  // Empty SGML balance leaves and missing aggregate closures can make
  // Actual's transaction-only parser reject otherwise readable posted rows.
  const tail = statement.text.slice(offset, statement.end).replace(
    /<LEDGERBAL\s*>(?:(?!<\/?LEDGERBAL\s*>|<AVAILBAL\s*>)[^])*?(?:<\/LEDGERBAL\s*>|(?=<LEDGERBAL\s*>|<AVAILBAL\s*>|$))/g, '',
  );
  const text = statement.text.slice(0, offset) + tail + statement.text.slice(statement.end);
  return Buffer.from(statement.last4 === undefined
    ? text.replace(/<ACCTID\s*>\s*(?:<\/ACCTID\s*>)?(?=\s*<)/g, '')
    : text, 'latin1');
}

const checkingHeader = ['Details', 'Posting Date', 'Description', 'Amount', 'Type', 'Balance', 'Check or Slip #'];
const cardHeader = ['Transaction Date', 'Post Date', 'Description', 'Category', 'Type', 'Amount', 'Memo'];

export function normalizeCsv([header, ...data]: string[][]): ImportRow[] {
  const matches = (expected: string[]) => header?.length === expected.length && expected.every((field, i) => header[i] === field);
  const checking = matches(checkingHeader);
  if (!checking && !matches(cardHeader)) throw new Error('Unrecognized Chase CSV headers.');
  const occurrences = new Map<string, number>();
  return data.map(row => {
    // Chase checking exports may include an extra trailing delimiter on data rows.
    if (checking && row.length === header.length + 1 && row.at(-1) === '') row = row.slice(0, -1);
    if (row.length !== header.length) throw new Error('A Chase CSV row has the wrong number of columns.');
    const [,, payee] = row;
    const date = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(row[1]);
    if (!date) throw new Error('Statement has an invalid posting date.');
    const postedDate = `${date[3]}-${date[1]}-${date[2]}`;
    const amountMinor = toCents(row[checking ? 3 : 5]);
    const key = createHash('sha256').update(JSON.stringify([
      checking ? 'checking' : 'card', postedDate, amountMinor, payee, row[4],
      ...(checking ? [row[0], row[6]] : [row[0]]),
    ])).digest('hex');
    const index = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, index);
    return { payee, postedDate, amountMinor, imported_id: `chase-csv:${key}:${index}` };
  });
}

// Actual normalizes dates and amounts before returning rows. Check the original
// tokens so a rollover, rounding or permissive number parse cannot go unnoticed.
function verifyOfxValues(contents: Buffer, rows: ImportRow[]): void {
  const text = contents.toString('latin1');
  const blocks = [...text.matchAll(/<STMTTRN\s*>([^]*?)<\/STMTTRN\s*>/g)];
  if (blocks.length !== rows.length || [...text.matchAll(/<STMTTRN\s*>/g)].length !== rows.length) {
    throw new Error('Statement transaction count disagrees with the Actual parser.');
  }
  for (const [index, [, block]] of blocks.entries()) {
    const amounts = [...block.matchAll(/<TRNAMT\s*>([^<\r\n]*)/g)];
    const dates = [...block.matchAll(/<DTPOSTED\s*>([^<\r\n]*)/g)];
    const date = /^(\d{4})(\d{2})(\d{2})(?:\d{6}(?:\.\d+)?(?:\[[^\]]+\])?)?$/.exec(dates[0]?.[1].trim() ?? '');
    if (dates.length !== 1 || !date || `${date[1]}-${date[2]}-${date[3]}` !== rows[index].postedDate ||
        amounts.length !== 1 || toCents(amounts[0][1]) !== rows[index].amountMinor) {
      throw new Error('Statement amount or posting date disagrees with the Actual parser.');
    }
  }
}

export function normalizeOfx(rows: readonly {
  amount: number;
  postedDate: string;
  fitid?: string;
  payee?: string;
}[]): ImportRow[] {
  const fitids = new Set<string>();
  return rows.map(({ amount, postedDate, fitid, payee }) => {
    if (!fitid?.trim() || /^0+$/.test(fitid.trim()) || fitids.has(fitid)) {
      throw new Error('Statement has a missing, all-zero or duplicate FITID.');
    }
    fitids.add(fitid);
    // Stay below the point where a JS number's spacing could hide a cent.
    if (Math.abs(amount) >= 2 ** 46) throw new Error('OFX amount exceeds the supported range.');
    return { amountMinor: toCents(String(amount)), postedDate, imported_id: fitid, payee };
  });
}

export async function parseStatement(contents: Buffer, extension: string): Promise<ImportRow[]> {
  const format = extension === '.csv' ? 'csv' : 'ofx';
  const directory = await mkdtemp(join(tmpdir(), 'bgfin-statement-'));
  try {
    const snapshot = join(directory, `statement${extension}`);
    const input = format === 'ofx' ? transactionParserInput(contents) : contents;
    await writeFile(snapshot, input, { mode: 0o600 });
    const parsed = await parseActualFile(snapshot, format);
    try {
      const rows = parsed.format === 'csv' ? normalizeCsv(parsed.rows) : normalizeOfx(parsed.rows);
      if (parsed.format === 'ofx') verifyOfxValues(contents, rows);
      return parseImportRows(JSON.stringify(rows));
    } catch (error) {
      throw new InvalidStatement(error instanceof Error ? error.message : 'Invalid Chase statement.');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export const readChaseStatement: StatementReader<ImportRow> = async (contents, extension) => {
  if (extension !== '.csv' && isTargetQfx(contents.toString('latin1')))
    throw new InvalidStatement('Statement bank conflicts with the selected alias.');
  const rows = await parseStatement(contents, extension);
  if (extension !== '.csv' && rows.some(row => isTargetFitId(row.imported_id)))
    throw new InvalidStatement('Statement bank conflicts with the selected alias.');
  return { rows, balance: readStatementBalance(contents, extension) };
};

export const readTargetStatement: StatementReader<ImportRow> = async (contents, extension) => {
  const account = ofxStatement(contents);
  if (!account.card || !account.last4)
    throw new InvalidStatement('Expected a Target credit-card statement with an account identifier.');
  if (!isTargetQfx(account.text))
    throw new InvalidStatement('Statement bank conflicts with the selected alias.');
  const rows = await parseStatement(contents, extension);
  if (rows.some(row => !isTargetFitId(row.imported_id)))
    throw new InvalidStatement('Statement has an invalid Target FITID.');
  return { rows, balance: readStatementBalance(contents, extension) };
};
