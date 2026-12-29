import registry from './import-diagnostics.json' with { type: 'json' };

export const importMessages = { ...registry.failures, ...registry.stages };
export const importNotices = registry.notices;
type ImportReason = keyof typeof importMessages;
type ImportStage = keyof typeof registry.stages;

export class ImportFailure extends Error {
  constructor(readonly reason: ImportReason) {
    super(importMessages[reason]);
  }
}

export const knownImportFailures: ReadonlySet<string> = new Set(Object.values(importMessages));

export function importFailureMessage(error: unknown, stage: ImportStage): string {
  return importMessages[error instanceof ImportFailure ? error.reason : stage];
}

export async function atImportStage<T>(stage: ImportStage, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ImportFailure) throw error;
    throw new ImportFailure(stage);
  }
}
