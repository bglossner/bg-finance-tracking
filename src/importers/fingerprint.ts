import { createHash } from 'node:crypto';

export function fingerprintIds(bank: string) {
  const occurrences = new Map<string, number>();
  return (fields: readonly (string | number)[]): string => {
    const key = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    const index = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, index);
    return `${bank}:${key}:${index}`;
  };
}
