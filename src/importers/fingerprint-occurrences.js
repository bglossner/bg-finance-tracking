/** @param {string} namespace */
export function fingerprintOccurrences(namespace) {
  /** @type {Map<string, number>} */
  const occurrences = new Map();
  /** @param {string} hash */
  return hash => {
    const index = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, index);
    return `${namespace}:${hash}:${index}`;
  };
}
