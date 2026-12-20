// What `--require-exercised` counts. A run that records which edits the tests reached can take a survivor or a
// timeout as proof that the scope was exercised. A run of plain source rewrites cannot (its survivors may never
// have been reached), and there only a kill counts. Kills copied from an earlier report prove nothing about
// this run.
export function reportRecordsReachability(report: any): boolean {
  return report.capabilities ? report.capabilities.reachability === true : report.runner !== 'node';
}

export function countExercisedMutants(report: any): number {
  const statuses = reportRecordsReachability(report) ? ['killed', 'survived', 'timeout'] : ['killed'];
  return (report.mutants ?? []).filter((mutant: any) => statuses.includes(mutant.status) && mutant.evidence !== 'prior-report').length;
}
