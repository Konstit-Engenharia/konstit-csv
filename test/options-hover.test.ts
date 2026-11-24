import {
  expect,
  test,
} from 'bun:test';
import { join } from 'node:path';
import ts from 'typescript';

const methods = ['rows', 'batches', 'count', 'parse'] as const;
const strictModes = ['omitted', 'false', 'true'] as const;
const cases = strictModes.flatMap((strict) => [
  { declaration: 'inline', strict },
  { declaration: 'satisfies', strict },
]);

test.each(cases)('option hover documentation with $declaration options and strict $strict', ({ declaration, strict }) => {
  const source = `
    import { csv, type CsvRowsOptions, type CsvBatchesOptions, type CsvCountOptions, type CsvParseOptions } from '../src/index.ts';
    ${
    methods.map((method) => {
      const options = `{
      chunkSize: 1024,
      maxRecordBytes: 8192,
      delimiter: ';',
      encoding: 'latin1',
      columns: [2, 0, 1] as const,
      fixedColumns: 3,
      skipRows: 1,
      skipEmptyLines: true,
      limit: 2,
      expectedHeaders: ['a', 'b', 'c'],
      requireHeader: true,
      minDataRows: 1,
      ${strict === 'omitted' ? '' : `strict: ${strict},`}
      where: csv.column(0).equals('a'),
      ${method === 'parse' ? '' : 'compression: { format: \'zip\', entry: \'data.csv\' },'}
      ${method === 'rows' ? 'reuseArrays: true,' : ''}
    }`;
      const typeName = `Csv${method.charAt(0).toUpperCase()}${method.slice(1)}Options`;
      const type = method === 'rows' || method === 'parse' ? `${typeName}<readonly [2, 0, 1]>` : typeName;
      const argument = declaration === 'satisfies' ? `${options} satisfies ${type}` : options;
      return `void csv.${method}(${method === 'parse' ? 'new Uint8Array()' : '\'data.csv\''}, ${argument});`;
    }).join('\n')
  }
  `;
  expect(checkHovers(source)).toBe(strict === 'omitted' ? 62 : 66);
});

test('named rows, named counts, batch modes, and option definitions expose hover documentation', () => {
  const source = `
    import { csv, defineRowsOptions, defineCountOptions, type CsvNamedRowsOptions } from '../src/index.ts';
    void csv.rows('data.csv', {
      headers: true,
      columns: ['id'],
      mapped: true,
      skipRows: 2,
      where: (column) => column('id').equals('1'),
      transform: (column) => [column('id').trim()],
    });
    void csv.rows('data.csv', { headers: ['id', 'name'], columns: ['name'], reuseArrays: true });
    void csv.rows('data.csv', { headers: ['id', 'name'], mapped: true, strict: true, quote: true, recordDelimiter: undefined });
    void csv.rows('data.csv', { headers: true, skipRows: 1 });
    void csv.rows('data.csv', { headers: undefined, mapped: false, quote: false, recordDelimiter: '\\n' });
    void csv.rows('data.csv', {
      headers: ['id'],
      columns: ['id'],
      mapped: true,
    } satisfies CsvNamedRowsOptions<readonly ['id']>);
    void csv.parse(new Uint8Array(), {});
    void csv.count('data.csv', { headers: true, skipRows: 1, where: (column) => column('id').equals('1') });
    void csv.count('data.csv', { headers: undefined, skipRows: 1 });
    void csv.batches('data.csv', { output: 'fields', transform: [csv.column(0).trim()] });
    void csv.batches('data.csv', {
      output: 'raw-records',
      quote: false,
      recordDelimiter: '\\n',
      encoding: 'latin1',
      transform: undefined,
      skipRows: 1,
    });
    void defineRowsOptions({
      headers: ['id'],
      columns: ['id'],
      mapped: true,
      skipRows: 1,
      transform: (column) => [column('id').trim()],
    });
    void defineRowsOptions({ columns: [0], skipRows: 1 });
    void defineCountOptions({ headers: true, skipRows: 1, where: (column) => column('id').equals('1') });
    void defineCountOptions({ skipRows: 1, strict: true, quote: true, recordDelimiter: undefined });
  `;
  expect(checkHovers(source)).toBe(50);
});

test('low-level parser options and nested predicates expose hover documentation', () => {
  const source = `
    import { csv, NativeCsvParser, parseCsvBuffer, parseCsvFile, parseCsvFileProjected, countCsvFile } from '../src/index.ts';
    void new NativeCsvParser({ skipRows: 1, filterProgram: [{ column: 1, value: 'active' }, { operator: 'not', operandCount: 1 }] });
    void parseCsvBuffer(new Uint8Array(), { skipRows: 1, limit: 1, columns: [0] });
    void parseCsvFile('data.csv', { skipRows: 1, limit: 1, columns: [0] });
    void parseCsvFileProjected('data.csv', { columns: [0], filters: [{ column: 1, value: 'active' }] });
    void countCsvFile('data.csv', { skipRows: 1, limit: 1 });
    void csv.findCsvSafeShards('data.csv', 1, { delimiter: ';', encoding: 'latin1' });
  `;
  expect(checkHovers(source)).toBe(20);
});

test('reusable options in the typed-options example expose hover documentation', async () => {
  const fileName = join(import.meta.dir, '..', 'examples', 'api-typed-options.ts');
  const source = await Bun.file(fileName).text();
  expect(checkHovers(source, fileName, (property) => ts.isSatisfiesExpression(property.parent.parent))).toBeGreaterThan(0);
});

function checkHovers(
  source: string,
  fileName = join(import.meta.dir, 'options-hover-fixture.ts'),
  includeProperty: (property: ts.PropertyAssignment | ts.ShorthandPropertyAssignment) => boolean = () => true,
): number {
  const options: ts.CompilerOptions = {
    allowImportingTsExtensions: true,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ESNext,
    types: ['bun'],
  };
  const service = ts.createLanguageService({
    ...ts.sys,
    getCompilationSettings: () => options,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getScriptFileNames: () => [fileName],
    getScriptSnapshot: (path) => {
      const contents = path === fileName ? source : ts.sys.readFile(path);
      return contents === undefined ? undefined : ts.ScriptSnapshot.fromString(contents);
    },
    getScriptVersion: () => '0',
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  });

  try {
    expect(service.getSyntacticDiagnostics(fileName)).toEqual([]);
    expect(service.getSemanticDiagnostics(fileName).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')))
      .toEqual([]);
    const program = service.getProgram();
    const sourceFile = program?.getSourceFile(fileName);
    if (program === undefined || sourceFile === undefined) {
      throw new Error('Hover fixture is missing from the language service');
    }
    const checker = program.getTypeChecker();
    let checkedProperties = 0;

    function checkHover(node: ts.Node): void {
      if (ts.isVoidExpression(node) && (ts.isCallExpression(node.expression) || ts.isNewExpression(node.expression))) {
        const signature = checker.getResolvedSignature(node.expression);
        const documentation = ts.displayPartsToString(signature?.getDocumentationComment(checker));
        expect(documentation, `JSDoc for the selected overload of ${node.expression.expression.getText()}`).not.toBe('');
      }
      if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && includeProperty(node)) {
        const info = service.getQuickInfoAtPosition(fileName, node.name.getStart());
        const documentation = ts.displayPartsToString(info?.documentation);
        const { line, character } = node.getSourceFile().getLineAndCharacterOfPosition(node.name.getStart());
        expect(documentation, `JSDoc for ${node.name.getText()} at ${line + 1}:${character + 1}`).not.toBe('');
        if (node.name.getText() === 'where') {
          expect(documentation.toLowerCase()).toContain('filter');
        }
        checkedProperties += 1;
      }
      ts.forEachChild(node, checkHover);
    }

    checkHover(sourceFile);
    return checkedProperties;
  } finally {
    service.dispose();
  }
}
