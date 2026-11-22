import {
  expect,
  test,
} from 'bun:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

test('completes literal header names in named projections, filters, and transforms', () => {
  const file = fileURLToPath(new URL('named-rows-completion-input.ts', import.meta.url));
  const marked = `
import { csv } from '../src/index.ts';
const headers = ['id', 'name', 'state', 'email'] as const;
csv.rows('people.csv', { headers: ['id', 'name', 'state', 'email'], columns: ['|'] });
csv.rows('people.csv', { headers, columns: ['|'], mapped: true });
csv.rows('people.csv', { headers, where: (column) => column('|').equals('SP') });
csv.rows('people.csv', { headers, transform: (column) => [column('|').trim()] });
`;
  const source = marked.replaceAll('|', '');
  const service = ts.createLanguageService({
    ...ts.sys,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCompilationSettings: () => ({
      strict: true,
      module: ts.ModuleKind.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ESNext,
      allowImportingTsExtensions: true,
      noEmit: true,
      types: ['bun'],
    }),
    getScriptFileNames: () => [file],
    getScriptVersion: () => '0',
    getScriptSnapshot: (path) => {
      const contents = path === file ? source : ts.sys.readFile(path);
      return contents === undefined ? undefined : ts.ScriptSnapshot.fromString(contents);
    },
    getDefaultLibFileName: ts.getDefaultLibFilePath,
  });
  try {
    for (const [removed, match,] of [...marked.matchAll(/\|/g)].entries()) {
      const completion = service.getCompletionsAtPosition(file, match.index - removed, {});
      expect(completion?.entries.map(({ name }) => name).toSorted()).toEqual(['email', 'id', 'name', 'state']);
    }
  } finally {
    service.dispose();
  }
});
