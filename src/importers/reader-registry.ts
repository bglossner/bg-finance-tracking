import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname, matchesGlob } from 'node:path';
import type { ImportRow } from '../actual.js';
import { ImportFailure } from '../import-diagnostics.js';
import { readBofaStatement } from './bofa.js';
import { ofxRouting, readChaseStatement, readTargetStatement } from './chase.js';
import { readSoFiStatement } from './sofi.js';
import type { AccountFamily, ParsedStatement, StatementExtension, StatementReader } from './source-adapter.js';

type Formats = Partial<Record<StatementExtension, StatementReader<ImportRow>>>;
const readers = {
  chase: { '.csv': readChaseStatement, '.qfx': readChaseStatement, '.ofx': readChaseStatement },
  sofi: { '.csv': readSoFiStatement },
  bofa: { '.csv': readBofaStatement },
  target: { '.qfx': readTargetStatement, '.ofx': readTargetStatement },
} satisfies Record<string, Formats>;

type Bank = keyof typeof readers;
interface AccountRoute {
  actualAccount: string;
  last4: string;
  filename: string;
  bank: Bank;
  family?: AccountFamily;
}

export type Routes = ReadonlyMap<string, AccountRoute>;
export type ReaderFilter = (bank: Bank, extension: StatementExtension) => boolean;
export type RoutedStatement = ParsedStatement<ImportRow> & {
  alias: string;
  extension: StatementExtension;
  hash: string;
};

export function parseAccounts(contents: string): Routes {
  try {
    const config: unknown = JSON.parse(contents);
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
    const routes = new Map<string, AccountRoute>();
    for (const [alias, value] of Object.entries(config)) {
      if (!alias.trim() || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      const { actualAccount, last4, filename, bank = 'chase' } = value;
      if (typeof actualAccount !== 'string' || !actualAccount.trim() ||
          typeof last4 !== 'string' || !/^\d{4}$/.test(last4) ||
          typeof filename !== 'string' || !filename.trim() || /[/\\]/.test(filename) ||
          typeof bank !== 'string' || !Object.hasOwn(readers, bank)) throw new Error();
      const family = bank === 'bofa' ? value.family : undefined;
      if (family !== undefined && family !== 'deposit' && family !== 'card') throw new Error();
      routes.set(alias, { actualAccount, last4, filename, bank: bank as Bank, ...(family && { family }) });
    }
    return routes;
  } catch {
    throw new ImportFailure('invalidAccounts');
  }
}

function readerFor(bank: Bank, extension: StatementExtension) {
  const formats: Formats = readers[bank];
  return formats[extension];
}

export function statementExtension(path: string): StatementExtension | undefined {
  const extension = extname(path).toLowerCase();
  if (extension === '.csv' || extension === '.qfx' || extension === '.ofx') return extension;
}

export function matchStatement(
  routes: Routes, path: string, contents: Buffer, extension: StatementExtension, alias?: string,
  acceptReader: ReaderFilter = () => true,
): string {
  const { last4, bank } = extension === '.csv' ? {} : ofxRouting(contents);
  if (alias !== undefined) {
    const route = routes.get(alias);
    if (!route) throw new Error('Unknown account alias.');
    if (!readerFor(route.bank, extension)) throw new Error('Unsupported file extension for the selected account bank.');
    if (!acceptReader(route.bank, extension)) throw new Error('Unsupported file extension.');
    if (last4 !== undefined && route.last4 !== last4) throw new Error('Statement account conflicts with the selected alias.');
    if (bank !== undefined && bank !== route.bank) throw new Error('Statement bank conflicts with the selected alias.');
    return alias;
  }
  if (extension !== '.csv' && last4 === undefined) {
    throw new Error('Statement has no account identifier. Supply --account explicitly.');
  }
  const filename = basename(path);
  const matches = [...routes].filter(([, route]) => readerFor(route.bank, extension) &&
    (matchesGlob(filename, route.filename) || (bank === route.bank && last4 !== undefined && route.last4 === last4)));
  const eligible = matches.filter(([, route]) => acceptReader(route.bank, extension));
  if (matches.length && !eligible.length) throw new Error('Unsupported file extension.');
  if (eligible.length !== 1) throw new Error(eligible.length ? 'Ambiguous statement account.' : 'Unmatched statement account.');
  const [matchedAlias, route] = eligible[0];
  if (bank !== undefined && bank !== route.bank) throw new Error('Statement bank conflicts with the filename match.');
  if (last4 !== undefined && route.last4 !== last4) throw new Error('Statement account conflicts with the filename match.');
  return matchedAlias;
}

export async function readStatement(contents: Buffer, extension: StatementExtension, bank: Bank, family?: AccountFamily) {
  const reader = readerFor(bank, extension);
  if (!reader) throw new Error('Unsupported file extension for the selected account bank.');
  return reader(contents, extension, family);
}

export function statementHash(contents: Buffer): string {
  return createHash('sha256').update(contents).digest('hex');
}

export async function readStatementFile(path: string, { routes, alias }: { routes: Routes; alias?: string }) {
  const extension = statementExtension(path);
  if (!extension) throw new Error('Expected a CSV, QFX or OFX file.');
  const contents = await readFile(path).catch(() => { throw new Error('Cannot read statement file.'); });
  const matched = matchStatement(routes, path, contents, extension, alias);
  const route = routes.get(matched)!;
  const statement = await readStatement(contents, extension, route.bank, route.family);
  return { ...statement, account: route.actualAccount, alias: matched, extension, hash: statementHash(contents) };
}
