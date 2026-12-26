// Shared domain types for targeted-mutation-ts.
// Imported via `import type` so zero runtime code or circular imports are emitted.

export type ByteSpan = [number, number];

export interface SourceLocation {
  file: string;
  line: number;
  column: number;
  start: number;
  end: number;
}

export interface CandidateLike {
  id?: string;
  rule?: string;
  mutatorName?: string;
  operator?: string;
  original?: string;
  replacement?: string;
  edit?: ByteSpan;
  operatorEdit?: ByteSpan;
  left?: ByteSpan;
  right?: ByteSpan;
  location?: Partial<SourceLocation>;
  reportLocation?: { file: string; line: number; column: number };
  status?: string;
  statusReason?: string;
  [key: string]: unknown;
}

export interface MutantRecord extends CandidateLike {
  durationMs?: number;
  id: string;
  location: SourceLocation;
  status: string;
  evidence?: string;
  run?: Record<string, unknown>;
}

export interface DiagnosticRecord {
  kind: string;
  rule?: string;
  location?: Partial<SourceLocation>;
  message?: string;
  leftSpan?: ByteSpan;
  rightSpan?: ByteSpan;
  strictEquality?: boolean;
  operandForm?: 'right';
  logicalOperator?: string;
  pureOperands?: boolean;
  constantForm?: 'true' | 'false';
  mutations?: Array<{
    id?: string;
    rule?: string;
    replacement?: string;
    status?: string;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface ExtractionRecord {
  file: string;
  path: string;
  reason?: string;
  diagnostics?: unknown[];
  fallback?: unknown;
  ignored?: number;
  sha256?: string;
  digest?: string;
  [key: string]: unknown;
}

export interface PriorKilledEntry {
  tests?: unknown[];
  source?: string;
  [key: string]: unknown;
}

export interface ScopeSubject {
  file: string;
  input: Buffer;
  sites: MutantRecord[];
  digest?: string;
}

export interface TestCaseResult {
  id?: string;
  name?: string;
  fullName?: string;
  file?: string;
  status: string;
  duration?: number;
  [key: string]: unknown;
}

export interface TrialRunResult {
  status: string;
  tests?: TestCaseResult[];
  errors?: unknown[];
  stderr?: string;
  stdout?: string;
  durationMs?: number;
  timedOut?: boolean;
  interrupted?: boolean;
  attempt?: number | string;
  runnerPid?: number;
  serverPid?: number;
  statusReason?: string;
  [key: string]: unknown;
}

export interface ComparisonTraceRow {
  site: number | string;
  test?: string;
  lhs?: unknown;
  rhs?: unknown;
  result?: unknown;
  [key: string]: unknown;
}

export interface WeakenedSummary {
  since: string;
  count: number;
  checked: number;
  totalSurvivors: number;
  unchecked: number;
  limit: number;
  changedTests: string[];
}

export interface AnalysisReport {
  audit?: { reexecuted: number; inconclusive?: number };
  schemaVersion: number;
  runner: string;
  evaluation: string;
  extraction: ExtractionRecord[];
  scannedFileList?: string[];
  mutants: MutantRecord[];
  diagnostics: DiagnosticRecord[];
  weakened?: WeakenedSummary;
  baseline?: {
    status: string;
    tests: number;
    statusReason?: string;
    errors?: unknown[];
    [key: string]: unknown;
  };
  instrumented?: Record<string, unknown>;
  selection?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface FunctionSummaryRow {
  file: string;
  function: string;
  line: number;
  edits: number;
  killed: number;
  survived: number;
  gaps: number;
  timeout: number;
  unreached: number;
}
