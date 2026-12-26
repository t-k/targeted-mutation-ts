type Row = Record<string, unknown>;

function mapRows(report: object, convert: (row: Row) => Row): Row {
  const result: Row = { ...report };
  for (const section of ['mutants', 'diagnostics']) {
    const rows = result[section];
    if (Array.isArray(rows)) {
      result[section] = rows.map(row => row && typeof row === 'object' ? convert(row) : row);
    }
  }
  return result;
}

const testFields = new Set<PropertyKey>(['id', 'project', 'file', 'name']);

function validCompactTest(value: unknown): boolean {
  if (typeof value === 'string') return true;
  if (!value || typeof value !== 'object') return false;
  if (!Object.hasOwn(value, 'file') || !Object.hasOwn(value, 'name')) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype && prototype !== Object.prototype) return false;
  const test = value as Row;
  return Reflect.ownKeys(test).every(key => testFields.has(key) && typeof test[key as string] === 'string');
}

function testKey(test: unknown): string {
  if (typeof test === 'string') return JSON.stringify(['s', test]);
  const row = test as Row;
  const hasId = Object.hasOwn(row, 'id');
  const hasProject = Object.hasOwn(row, 'project');
  return JSON.stringify(['o', hasId, hasId ? row.id : null, hasProject, hasProject ? row.project : null, row.file, row.name]);
}

export function compactReport(report: object): Row {
  if (Object.hasOwn(report, 'testCatalog')) return { ...report };
  for (const section of ['mutants', 'diagnostics']) {
    const rows = (report as Row)[section];
    if (Array.isArray(rows) && rows.some(row => row && typeof row === 'object' && Object.hasOwn(row, 'reachedTestIds'))) {
      return { ...report };
    }
  }
  const testCatalog: unknown[] = [];
  const indices = new Map<string, number>();
  function intern(test: unknown): number {
    const key = testKey(test);
    if (indices.has(key)) return indices.get(key)!;
    const index = testCatalog.length;
    indices.set(key, index);
    testCatalog.push(test);
    return index;
  }
  const result = mapRows(report, row => {
    const { reachedTests, ...rest } = row;
    if (!Array.isArray(reachedTests) || Object.hasOwn(row, 'reachedTestIds')) return row;
    for (const test of reachedTests) {
      if (!validCompactTest(test)) return row;
    }
    return { ...rest, reachedTestIds: reachedTests.map(intern) };
  });
  // Without a catalog the reader leaves empty arrays untouched.
  return testCatalog.length ? { ...result, testCatalog } : { ...report };
}

export function expandCompactReport<T>(report: T): T {
  const input = report as Row;
  if (!Array.isArray(input?.testCatalog)) return report;
  const { testCatalog, ...rest } = input;
  return mapRows(rest, row => {
    if (!Object.hasOwn(row, 'reachedTestIds')) return row;
    const { reachedTestIds, ...fields } = row;
    if (Object.hasOwn(row, 'reachedTests') || !Array.isArray(reachedTestIds)) return fields;
    const reachedTests = reachedTestIds
      .filter(id => Number.isInteger(id) && id >= 0 && id < testCatalog.length)
      .map(id => testCatalog[id]).filter(validCompactTest);
    return { ...fields, reachedTests };
  }) as T;
}

export function serializeReportJson(report: object, { compact = false }: { compact?: boolean } = {}): string {
  return compact ? JSON.stringify(compactReport(report)) : JSON.stringify(report, null, 2);
}
