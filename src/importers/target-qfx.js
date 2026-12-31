import { fingerprintOccurrences } from './fingerprint-occurrences.js';
import { toCents } from './money.js';
import { sha256Hex } from './sha256.js';

export const targetQfxHeader = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>',
].join('\n') + '\n';

const targetInstitution = '<FI><ORG>Target Circle Card</ORG></FI>';

export function isTargetQfx(text) {
  const signon = /<OFX\s*>\s*<SIGNONMSGSRSV1\s*>\s*<SONRS\s*>([^]*?)<\/SONRS\s*>/.exec(text);
  return /<FI\s*>\s*<ORG\s*>\s*Target Circle Card\s*<\/ORG\s*>\s*<\/FI\s*>/.test(signon?.[1] ?? '');
}

const targetSourceId = /^[A-Za-z0-9._-]{1,248}$/;

export function isTargetFitId(fitId) {
  if (!fitId.startsWith('target:')) return false;
  const suffix = fitId.slice('target:'.length);
  return (targetSourceId.test(suffix) && !/^0+$/.test(suffix)) ||
    /^row:[a-f0-9]{64}:[1-9]\d{0,3}$/.test(suffix);
}

function targetXmlText(value) {
  if (/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(value))
    throw new Error('Target activity contains invalid XML text.');
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
  return value.replace(/[&<>"']/g, c => entities[c]);
}

function targetOfxAmount(cents) {
  const absolute = BigInt(Math.abs(cents));
  return `${cents < 0 ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
}

function targetSignedCents(decimal) {
  return -toCents(decimal.replace(/(\.\d{2})0+$/, '$1'));
}

export function parseTargetAccountSummary(text) {
  return JSON.parse(text, (key, value, context) => {
    if (key !== 'currentBalanceAmount') return value;
    if (typeof value !== 'number' || !context?.source)
      throw new Error('Target returned an invalid account balance.');
    return targetSignedCents(context.source);
  });
}

export function parseTargetActivity(text) {
  // Preserve the API's original decimal text before checking cent precision.
  return JSON.parse(text, (key, value, context) => {
    if (key !== 'transactionAmount') return value;
    if (typeof value !== 'number' || !context?.source)
      throw new Error('Target returned an invalid transaction amount.');
    return context.source;
  });
}

/** @param {number} [balanceMinor] */
export async function targetQfx(transactions, last4, from, to, balanceMinor) {
  const occurrence = fingerprintOccurrences('target:row');
  const byId = new Map();
  const rows = [];
  for (const transaction of transactions) {
    const { postDate, description, merchantDescription, transactionAmount, transactionCode, transactionId } = transaction;
    const code = transactionCode?.display;
    if (typeof description !== 'string' || !description.trim() || typeof code !== 'string' || !code.trim() ||
        typeof transactionAmount !== 'string') throw new Error('Target returned an invalid posting.');
    const cents = targetSignedCents(transactionAmount);
    if (Math.abs(cents) >= 2 ** 46 * 100) throw new Error('Target posting amount exceeds the supported range.');
    let payee = description;
    const fingerprint = JSON.stringify([postDate, cents, description, code]);
    if (transactionId != null && typeof transactionId !== 'string')
      throw new Error('Target returned an invalid transaction ID.');
    let fitId;
    if (transactionId == null || transactionId === '' || /^0+$/.test(transactionId)) {
      fitId = occurrence(await sha256Hex(fingerprint));
    } else {
      if (!targetSourceId.test(transactionId))
        throw new Error('Target returned an invalid transaction ID.');
      if (typeof merchantDescription === 'string' && merchantDescription.trim()) payee = merchantDescription;
      const content = JSON.stringify([fingerprint, payee]);
      if (byId.has(transactionId)) {
        if (byId.get(transactionId) !== content) return { reason: 'transaction-conflict' };
        continue;
      }
      byId.set(transactionId, content);
      fitId = `target:${transactionId}`;
    }
    const type = code === 'Interest' ? 'INT' : cents < 0 ? 'DEBIT' : 'CREDIT';
    rows.push(`<STMTTRN><TRNTYPE>${type}</TRNTYPE><DTPOSTED>${postDate.replaceAll('-', '')}</DTPOSTED>` +
      `<TRNAMT>${targetOfxAmount(cents)}</TRNAMT><FITID>${fitId}</FITID>` +
      `<NAME>${targetXmlText(payee)}</NAME><MEMO>${targetXmlText(description)}</MEMO></STMTTRN>`);
  }

  const start = from.replaceAll('-', '');
  const end = to.replaceAll('-', '');
  const ledger = balanceMinor === undefined ? '' :
    `\n<LEDGERBAL><BALAMT>${targetOfxAmount(balanceMinor)}</BALAMT><DTASOF>${end}</DTASOF></LEDGERBAL>`;
  return { text: `${targetQfxHeader}<OFX>
<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>
<DTSERVER>${end}000000</DTSERVER><LANGUAGE>ENG</LANGUAGE>${targetInstitution}</SONRS></SIGNONMSGSRSV1>
<CREDITCARDMSGSRSV1><CCSTMTTRNRS><TRNUID>0</TRNUID><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>
<CCSTMTRS><CURDEF>USD</CURDEF><CCACCTFROM><ACCTID>${last4}</ACCTID></CCACCTFROM>
<BANKTRANLIST><DTSTART>${start}000000</DTSTART><DTEND>${end}235959</DTEND>
${rows.join('\n')}
</BANKTRANLIST>${ledger}</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>
</OFX>
` };
}
