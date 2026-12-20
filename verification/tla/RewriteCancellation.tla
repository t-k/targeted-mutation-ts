-------------------------- MODULE RewriteCancellation --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Guard
VARIABLES stage, aborted, launches, atAbort, edit, known, saved, unresolved
vars == <<stage, aborted, launches, atAbort, edit, known, saved, unresolved>>

Edits == 1..2
Ready == {"baseline", "trial", "reset", "audit", "witness"}
Started == {"baseline-running", "trial-running", "reset-running", "audit-running", "witness-running"}

Init == /\ stage = "baseline" /\ aborted = FALSE /\ launches = 0 /\ atAbort = 0
        /\ edit = 1 /\ known = {} /\ saved = {} /\ unresolved = {}

Abort == /\ ~aborted /\ aborted' = TRUE /\ atAbort' = launches
         /\ UNCHANGED <<stage, launches, edit, known, saved, unresolved>>

Begin == /\ stage \in Ready /\ (Guard => ~aborted)
         /\ stage' = CASE stage = "baseline" -> "baseline-running"
                        [] stage = "trial" -> "trial-running"
                        [] stage = "reset" -> "reset-running"
                        [] stage = "audit" -> "audit-running"
                        [] OTHER -> "witness-running"
         /\ launches' = launches + 1
         /\ UNCHANGED <<edit, known, saved, aborted, atAbort, unresolved>>

Finish == /\ stage \in Started
          /\ stage' = CASE stage = "baseline-running" -> "trial"
                         [] stage = "trial-running" -> "reset"
                         [] stage = "reset-running" -> "audit"
                         [] stage = "audit-running" -> "witness"
                         [] OTHER -> "commit"
          /\ known' = IF stage = "trial-running" THEN known \cup {edit} ELSE known
          /\ UNCHANGED <<aborted, launches, atAbort, edit, saved, unresolved>>

Save == /\ stage = "commit" /\ saved' = saved \cup {edit}
        /\ stage' = IF edit = 2 THEN "done" ELSE "trial"
        /\ edit' = edit + 1
        /\ UNCHANGED <<aborted, launches, atAbort, known, unresolved>>

Stop == /\ stage # "done" /\ aborted
        /\ saved' = known /\ unresolved' = Edits \ known /\ stage' = "done"
        /\ UNCHANGED <<launches, atAbort, edit, known, aborted>>

Advance == Begin \/ Finish \/ Save \/ Stop
Next == Abort \/ Advance \/ (stage = "done" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Advance)
NoRestart == aborted => launches = atAbort
NoFalseResults == /\ saved \subseteq known /\ unresolved \cap known = {}
                  /\ (stage = "done" => saved = known /\ saved \cup unresolved = Edits)
Terminated == <>(stage = "done")
================================================================================
