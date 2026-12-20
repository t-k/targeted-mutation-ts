-------------------------- MODULE ComparisonEvidence --------------------------
EXTENDS FiniteSets

(* The first suite has a surviving shift. A second suite may observe both adjacent values while
   reusing a boundary kill. A third may independently kill the shift. The current stage reaches
   no other edits. Processing these reports in any order must give the same verdict. *)
CONSTANTS AcceptEvidenceWithoutSurvivors, KeepLaterAssertion
VARIABLES read, audit, assertion, sameSource, complete, observedHere, shiftDetected,
          surviving, pinned, killed, retained
vars == <<read, audit, assertion, sameSource, complete, observedHere, shiftDetected,
          surviving, pinned, killed, retained>>
inputs == <<audit, assertion, sameSource, complete, observedHere, shiftDetected>>
Reports == {"unit", "integration", "third"}

Init ==
  /\ retained = FALSE
  /\ read = {}
  /\ audit \in BOOLEAN /\ assertion \in BOOLEAN
  /\ sameSource \in BOOLEAN /\ complete \in BOOLEAN
  /\ observedHere \in BOOLEAN /\ shiftDetected \in BOOLEAN
  /\ surviving = FALSE /\ pinned = observedHere /\ killed = FALSE

Load(r) ==
  /\ r \in Reports \ read
  /\ retained' = (retained \/ (r = "integration" /\ assertion /\ sameSource /\ ~audit /\ (KeepLaterAssertion \/ ~surviving)))
  /\ read' = read \cup {r}
  /\ surviving' = (surviving \/ (~audit /\ r = "unit"))
  /\ pinned' = (pinned \/ (~audit /\ r = "integration" /\ sameSource /\ complete
                           /\ AcceptEvidenceWithoutSurvivors))
  /\ killed' = (killed \/ (~audit /\ r = "third" /\ shiftDetected))
  /\ UNCHANGED inputs

Next == (\E r \in Reports : Load(r)) \/ (read = Reports /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

Carried == surviving /\ ~killed /\ (assertion \/ ~pinned)
NoInventedKills == killed => (~audit /\ shiftDetected /\ "third" \in read)
AuditIndependent == audit => (~Carried /\ ~killed)
AssertionKept == read = Reports /\ ~audit /\ sameSource /\ assertion /\ ~killed => retained
FinalCorrect == read = Reports =>
  (Carried = (~audit /\ ~shiftDetected /\ (assertion \/ (~observedHere /\ ~(sameSource /\ complete)))))
=============================================================================
