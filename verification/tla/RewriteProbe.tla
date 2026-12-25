---- MODULE RewriteProbe ----
EXTENDS Naturals
CONSTANT Invert
VARIABLES n, auditIgnored, outcome, probes, done, tried, skipped, ignoredKept, evaluation
vars == <<n, auditIgnored, outcome, probes, done, tried, skipped, ignoredKept, evaluation>>

Init == /\ n \in 1..3
        /\ auditIgnored \in 0..n
        /\ outcome = "pending"
        /\ probes = 0 /\ done = 0 /\ tried = 0 /\ skipped = 0 /\ ignoredKept = 0
        /\ evaluation = "evaluated"

Probe == /\ n > 1 /\ outcome = "pending"
         /\ outcome' \in {"passed", "failed", "error"}
         /\ probes' = probes + 1
         /\ UNCHANGED <<n, auditIgnored, done, tried, skipped, ignoredKept, evaluation>>

Trial == /\ n = 1 \/ outcome # "pending"
         /\ done < n
         /\ done' = done + 1
         /\ LET isIgnored == done < auditIgnored
                skip == n > 1 /\ ((outcome = "passed") # Invert)
            IN IF skip
               THEN IF isIgnored
                    THEN /\ ignoredKept' = ignoredKept + 1
                         /\ skipped' = skipped + 1
                         /\ tried' = tried
                         /\ evaluation' = "incomplete"
                    ELSE /\ skipped' = skipped + 1
                         /\ ignoredKept' = ignoredKept
                         /\ tried' = tried
                         /\ evaluation' = "incomplete"
               ELSE IF isIgnored
                    THEN /\ ignoredKept' = ignoredKept + 1
                         /\ tried' = tried + 1
                         /\ skipped' = skipped
                         /\ evaluation' = evaluation
                    ELSE /\ tried' = tried + 1
                         /\ skipped' = skipped
                         /\ ignoredKept' = ignoredKept
                         /\ evaluation' = evaluation
         /\ UNCHANGED <<n, auditIgnored, outcome, probes>>

Next == Probe \/ Trial \/ (done = n /\ UNCHANGED vars)

Once == probes <= 1 /\ (done > 0 => probes = (IF n > 1 THEN 1 ELSE 0))
SafeSkip == (skipped > 0 => outcome = "passed") /\ (tried > 0 => outcome # "passed")
IgnorePreserved == done = n => ignoredKept = auditIgnored
EvaluationIncomplete == skipped > 0 <=> evaluation = "incomplete"
====
