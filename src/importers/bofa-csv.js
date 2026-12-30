// This module is shared by the importer and the BofA userscript.
import { InvalidCsv, parseCsv } from './csv.js';
import { fingerprintOccurrences } from './fingerprint-occurrences.js';
import { toCents } from './money.js';
import { sha256Hex } from './sha256.js';

export const bofaDepositColumns = ['date', 'description', 'amount', 'running bal.'];
export const bofaCardColumns = ['posted date', 'reference number', 'payee', 'address', 'amount'];

const bofaOpening = /^beginning balance(?: as of (.+))?$/i;
const bofaEnding = /^ending balance(?: as of (.+))?$/i;

/** @typedef {{reference: string, postedDate: string, amountMinor: number, payee: string, address: string}} BofaCardRow */

/** @param {BofaCardRow} row */
function bofaCardContent({ postedDate, amountMinor, payee, address }) {
  return JSON.stringify([postedDate, amountMinor, payee, address]);
}

export function bofaCardContentIds() {
  const blankId = fingerprintOccurrences('bofa:card:row');
  /** @param {BofaCardRow} row */
  return async row => {
    const hash = await sha256Hex(bofaCardContent(row));
    return row.reference ? `bofa:card:${row.reference}:${hash}:1` : blankId(hash);
  };
}

export function bofaIsoDate(value) {
  const match = /^(\d{1,2})\/(\d{1,2})\/([1-9]\d{3})$/.exec(value.trim());
  if (!match) throw new InvalidCsv('BofA CSV has an invalid date.');
  const [, month, day, year] = match;
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const date = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso)
    throw new InvalidCsv('BofA CSV has an invalid date.');
  return iso;
}

export function bofaCents(value) {
  const text = value.trim();
  const parentheses = /^\(([^()]*)\)$/.exec(text);
  const number = parentheses ? `-${parentheses[1]}` : text;
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(number))
    throw new InvalidCsv('BofA CSV has an invalid amount.');
  try {
    return toCents(number.replaceAll(',', ''));
  } catch {
    throw new InvalidCsv('BofA CSV has an amount outside the supported range.');
  }
}

/** @param {string[] | undefined} header @param {string[]} columns */
function bofaColumnOrder(header, columns) {
  if (header?.length !== columns.length) return;
  const keys = header.map(key => key.trim().toLowerCase());
  const indexes = columns.map(column => keys.indexOf(column));
  if (!indexes.includes(-1)) return indexes;
}

function bofaSummaryWidth(header) {
  const keys = header?.map(key => key.trim().toLowerCase());
  if (keys?.length === 3 && keys[0] === 'description' && keys[1] === '' && keys[2] === 'summary amt.') return 3;
  if (keys?.length === 2 && keys[0] === 'description' && keys[1] === 'summary amt.') return 2;
  return 0;
}

function bofaSummary(rows, width) {
  const seen = new Set();
  let opening;
  let ending;
  let credits;
  let debits;
  for (const cells of rows) {
    if (cells.length !== width || (width === 3 && cells[1].trim()))
      throw new InvalidCsv('BofA CSV has an invalid summary row.');
    const label = cells[0].trim();
    const start = bofaOpening.exec(label);
    const end = bofaEnding.exec(label);
    const key = start ? 'beginning balance' : end ? 'ending balance' : label.toLowerCase();
    if ((!start && !end && key !== 'total credits' && key !== 'total debits') || seen.has(key))
      throw new InvalidCsv('BofA CSV has an unrecognized or repeated summary row.');
    seen.add(key);
    const amountMinor = bofaCents(cells[width - 1]);
    const date = (start ?? end)?.[1];
    const asOf = date ? bofaIsoDate(date) : undefined;
    if (start) opening = { amountMinor, asOf };
    if (end) ending = { amountMinor, asOf };
    if (key === 'total credits') credits = amountMinor;
    if (key === 'total debits') debits = amountMinor;
  }
  return { opening, ending, credits, debits };
}

function confirmBofaSummary(summary, rows, openingRow) {
  const { opening, ending, credits, debits } = summary ?? {};
  const start = opening ?? openingRow;
  const asOf = [opening?.asOf ?? '', openingRow?.asOf ?? '', openingRow?.tableDate ?? ''].sort().at(-1);
  if (asOf && ((ending?.asOf && asOf > ending.asOf) || rows.some(row => row.postedDate < asOf)))
    throw new InvalidCsv('BofA CSV has activity or a closing balance before its opening balance date.');
  if (!summary) return start;
  let actualCredits = 0n;
  let actualDebits = 0n;
  for (const { amountMinor } of rows) {
    if (amountMinor > 0) actualCredits += BigInt(amountMinor);
    else actualDebits += BigInt(amountMinor);
  }
  if ((opening && openingRow && (opening.amountMinor !== openingRow.amountMinor ||
        (opening.asOf && openingRow.asOf && opening.asOf !== openingRow.asOf))) ||
      (credits !== undefined && BigInt(credits) !== actualCredits) ||
      (debits !== undefined && BigInt(debits) !== actualDebits) ||
      (ending && !start && (credits === undefined || debits === undefined)) ||
      (start && ending && BigInt(start.amountMinor) + actualCredits + actualDebits !== BigInt(ending.amountMinor)))
    throw new InvalidCsv('BofA CSV summary does not match its transaction rows.');
  return start;
}

export function readBofaCsv(text, expectedFamily) {
  const records = parseCsv(text);
  const width = bofaSummaryWidth(records[0]);
  const headerIndex = width ? records.findIndex(row => bofaColumnOrder(row, bofaDepositColumns)) : 0;
  const header = records[headerIndex];
  const depositOrder = bofaColumnOrder(header, bofaDepositColumns);
  const cardOrder = width ? undefined : bofaColumnOrder(header, bofaCardColumns);
  const order = depositOrder ?? cardOrder;
  if (!order) throw new InvalidCsv('Unrecognized BofA CSV headers.');
  const family = depositOrder ? 'deposit' : 'card';
  if (expectedFamily !== undefined && family !== expectedFamily)
    throw new InvalidCsv('BofA CSV layout conflicts with the configured account family.');
  const summary = width ? bofaSummary(records.slice(1, headerIndex), width) : undefined;
  const ending = summary?.ending;
  const rows = [];
  const referencedRows = new Set();
  let openingRow;
  for (const record of records.slice(headerIndex + 1)) {
    if (record.length !== order.length) throw new InvalidCsv('A BofA CSV row has the wrong number of columns.');
    const cells = order.map(index => record[index]);
    const postedDate = bofaIsoDate(cells[0]);
    const payee = cells[family === 'deposit' ? 1 : 2].trim().replace(/\r\n?/g, '\n');
    if (!payee) throw new InvalidCsv('BofA CSV has a missing description or payee.');
    if (family === 'deposit') {
      const [, , amount, runningBalance] = cells;
      const opening = !amount.trim() && bofaOpening.exec(payee);
      if (opening) {
        if (openingRow !== undefined || rows.length) throw new InvalidCsv('BofA CSV has an unexpected opening balance row.');
        const asOf = opening[1] ? bofaIsoDate(opening[1]) : postedDate;
        openingRow = { amountMinor: bofaCents(runningBalance), asOf, tableDate: postedDate };
        continue;
      }
      const amountMinor = bofaCents(amount);
      const balanceMinor = runningBalance.trim() ? bofaCents(runningBalance) : undefined;
      if (ending?.asOf && postedDate > ending.asOf)
        throw new InvalidCsv('BofA CSV has a transaction after the ending balance date.');
      rows.push({ postedDate, payee, amountMinor, balanceMinor });
    } else {
      const reference = cells[1].trim();
      if (reference && (!/^\d+$/.test(reference) || /^0+$/.test(reference)))
        throw new InvalidCsv('BofA CSV has an invalid reference number.');
      const address = cells[3].trim().replace(/\r\n?/g, '\n');
      const row = { postedDate, payee, reference, address, amountMinor: bofaCents(cells[4]), cells };
      if (reference) {
        const key = `${reference}:${bofaCardContent(row)}`;
        if (referencedRows.has(key))
          throw new InvalidCsv('BofA CSV repeats an identical row with the same reference number.');
        referencedRows.add(key);
      }
      rows.push(row);
    }
  }
  const opening = confirmBofaSummary(summary, rows, openingRow);
  return { family, rows, opening, ending };
}
