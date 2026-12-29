import { createHash } from 'node:crypto';
import { fingerprintOccurrences } from './fingerprint-occurrences.js';

export function fingerprintIds(bank: string) {
  const nextId = fingerprintOccurrences(bank);
  return (fields: readonly (string | number)[]): string =>
    nextId(createHash('sha256').update(JSON.stringify(fields)).digest('hex'));
}
