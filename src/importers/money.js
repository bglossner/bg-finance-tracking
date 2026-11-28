// @ts-check

/** @param {string} value */
export function toCents(value) {
  const match = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error('Statement has an invalid amount.');
  const cents = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Statement amount exceeds the supported range.');
  return Number(match[1] === '-' ? -cents : cents);
}
