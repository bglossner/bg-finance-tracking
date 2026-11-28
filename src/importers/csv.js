// @ts-check

// This module is also bundled into the userscripts. Keep it browser-compatible.
export class InvalidCsv extends Error {}

/** @param {string} text @returns {string[][]} */
export function parseCsv(text) {
  const source = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let offset = 0;
  while (offset < source.length) {
    const start = offset;
    while (source[offset] === ' ' || source[offset] === '\t') offset++;
    let field = '';
    const quoted = source[offset] === '"';
    if (quoted) {
      for (;;) {
        const quote = source.indexOf('"', offset + 1);
        if (quote === -1) throw new InvalidCsv('CSV has an unclosed quoted field.');
        field += source.slice(offset + 1, quote);
        offset = quote + 1;
        if (source[offset] !== '"') break;
        field += '"';
      }
      while (source[offset] === ' ' || source[offset] === '\t') offset++;
    } else {
      while (offset < source.length && !',\r\n"'.includes(source[offset])) offset++;
      field = source.slice(start, offset);
    }
    row.push(field);
    const delimiter = source[offset++];
    if (delimiter === ',') {
      if (offset === source.length) row.push('');
      else continue;
    } else if (delimiter === '\r') {
      if (source[offset] === '\n') offset++;
    } else if (delimiter !== '\n' && delimiter !== undefined) {
      throw new InvalidCsv('CSV has an invalid field delimiter.');
    }
    if (row.length > 1 || row[0].trim() || quoted) rows.push(row);
    row = [];
  }
  return rows;
}

/** @param {string} text @param {readonly string[]} columns @returns {string[][]} */
export function readCsvTable(text, columns) {
  const [header, ...rows] = parseCsv(text);
  const keys = header?.map(cell => cell.trim().toLowerCase()) ?? [];
  const indexes = columns.map(column => keys.indexOf(column));
  if (keys.length !== columns.length || indexes.includes(-1)) throw new InvalidCsv('Unrecognized CSV headers.');
  return rows.map(row => {
    if (row.length !== keys.length) throw new InvalidCsv('A CSV row has the wrong number of columns.');
    return indexes.map(index => row[index]);
  });
}
