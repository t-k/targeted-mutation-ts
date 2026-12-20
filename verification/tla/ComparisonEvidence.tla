-------------------------- MODULE ComparisonEvidence --------------------------
EXTENDS FiniteSets

(* The first suite has a surviving shift. A second suite may observe both adjacent values while
   reusing a boundary kill. A third may independently kill the shift. The current stage reaches
   no other edits. Processing these reports in any order must give the same verdict. *)
CONSTANT AcceptEvidenceWithoutSurvivors
VARIABLES read, audit, assertion, sameSource, complete, observedHere, shiftDetected,
          surviving, pinned, killed
vars == <<read, audit, assertion, sameSource, complete, observedHere, shiftDetected,
          surviving, pinned, killed>>
inputs == <<audit, assertion, sameSource, complete, observedHere, shiftDetected>>
Reports == {"unit", "integration", "third"}

Init ==
  /\ read = {}
  /\ audit \in BOOLEAN /\ assertion \in BOOLEAN
  /\ sameSource \in BOOLEAN /\ complete \in BOOLEAN
  /\ observedHere \in BOOLEAN /\ shiftDetected \in BOOLEAN
  /\ surviving = FALSE /\ pinned = observedHere /\ killed = FALSE

Load(r) ==
  /\ r \in Reports \ read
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
FinalCorrect == read = Reports =>
  (Carried = (~audit /\ ~shiftDetected /\ (assertion \/ (~observedHere /\ ~(sameSource /\ complete)))))
=============================================================================
