interface ExercisedReport {
  runner?: string;
  capabilities?: { reachability?: unknown; [key: string]: unknown } | null;
  mutants?: Array<{ status?: string; evidence?: string; sourceVerdict?: unknown }> | null;
}

// What `--require-exercised` counts. A run that records which edits the tests reached can take a survivor or a
// timeout as proof that the scope was exercised. A run of plain source rewrites cannot (its survivors may never
// have been reached), and there only a kill counts. Kills copied from an earlier report prove nothing about
// this run.
export function reportRecordsReachability(report: ExercisedReport): boolean {
  return report.capabilities ? report.capabilities.reachability === true : report.runner !== 'node';
}

export function countExercisedMutants(report: ExercisedReport): number {
  const statuses: Array<string | undefined> = reportRecordsReachability(report) ? ['killed', 'survived', 'timeout'] : ['killed'];
  // A survivor set aside as equivalent has run all the same.
  const verdictOf = ({ status, sourceVerdict }: { status?: string; sourceVerdict?: unknown }) =>
    (status === 'ignored' && sourceVerdict === 'survived' ? 'survived' : status);
  return (report.mutants ?? []).filter(mutant => statuses.includes(verdictOf(mutant)) && mutant.evidence !== 'prior-report').length;
}
