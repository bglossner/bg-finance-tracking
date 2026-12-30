import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

// Compile the pinned engine's pure title normalizer. Calling Actual's dry-run
// importer for this would execute budget rules and could create payees.
const directory = new URL('../node_modules/@actual-app/core/src/server/accounts/title/', import.meta.url);
const read = file => readFileSync(new URL(file, directory), 'utf8');
const entry = read('index.ts').replace(/^import \{ (?:lowerCaseSet|specials) \} from '\.\/(?:lower-case|specials)';\r?\n/gm, '');
const source = [read('lower-case.ts'), read('specials.ts'), entry].join('\n');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
});
writeFileSync(new URL('../dist/src/actual-payee-title.js', import.meta.url),
  '// Compiled from @actual-app/core/src/server/accounts/title (ISC).\n' + outputText);
