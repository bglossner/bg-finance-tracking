import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importIntoActual, readStatementImportConfig } from './actual.js';
import { atImportStage, ImportFailure } from './import-diagnostics.js';
import type { runSingleStatement } from './inbox.js';
import { privateDirectory, validDate } from './state/intake-state.js';

type Options = Parameters<typeof runSingleStatement>[0];

export async function statementSettings(env: NodeJS.ProcessEnv, routes: Options['routes']) {
  const dataRoot = env.BGFIN_DATA_DIR;
  const cutoff = env.BGFIN_HISTORY_CUTOFF;
  if (!dataRoot) throw new ImportFailure('missingDataRoot');
  if (!validDate(cutoff) || !/^[1-9]/.test(cutoff)) throw new ImportFailure('invalidCutoff');
  if (!routes.size) throw new ImportFailure('missingAliases');
  const cache = join(dataRoot, 'state', 'actual-cache');
  const config = readStatementImportConfig({ ...env, ACTUAL_CACHE_DIR: cache }, '');
  let server: URL;
  try {
    server = new URL(config.serverURL);
  } catch {
    throw new ImportFailure('invalidServerUrl');
  }
  if (!['http:', 'https:'].includes(server.protocol)) throw new ImportFailure('invalidServerUrl');
  const budgetIdentity = JSON.stringify([server.href.replace(/\/+$/, ''), config.syncId]);
  const repository = await atImportStage('intakeRoot', () => realpath(fileURLToPath(new URL('../../', import.meta.url))));
  const importRows: Options['importRows'] = async (accountReference, rows, statement) => {
    await privateDirectory(cache, 'state', true);
    const api = await atImportStage('budgetConnection', () => import('@actual-app/api'));
    return importIntoActual(api, { ...config, accountReference }, rows, statement);
  };
  return { dataRoot, cutoff, repository, routes, budgetIdentity, importRows };
}

export async function quietActual<T>(run: () => Promise<T>): Promise<T> {
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const quiet = () => {};
  // Actual may log transaction fields from statement parsing or budget rules.
  Object.assign(console, { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet });
  try {
    return await run();
  } finally {
    Object.assign(console, original);
  }
}
