------------------------- MODULE WitnessFollowUpAbort -------------------------
(* One witness candidate or plan: a first trial, then K follow-up trials when the
   first one survives (singletons, witness checks). The signal can be aborted at
   any moment; a trial running at that moment, or asked for after it, ends
   without a verdict ("cut").

   TrackAll = TRUE models the fix: any cut trial makes the item unevaluated.
   TrackAll = FALSE models checking only the first trial. *)
EXTENDS Naturals

CONSTANTS K, TrackAll

VARIABLES aborted, done, cutAny, cutFirst, firstSurvived, reported

vars == <<aborted, done, cutAny, cutFirst, firstSurvived, reported>>

Trials == IF firstSurvived THEN K + 1 ELSE 1

Init ==
  /\ aborted = FALSE
  /\ done = 0
  /\ cutAny = FALSE
  /\ cutFirst = FALSE
  /\ firstSurvived \in BOOLEAN
  /\ reported = "none"

Abort ==
  /\ ~aborted
  /\ aborted' = TRUE
  /\ UNCHANGED <<done, cutAny, cutFirst, firstSurvived, reported>>

\* A trial ends: with its verdict, or cut when the signal is aborted.
RunTrial ==
  /\ reported = "none"
  /\ done < Trials
  /\ \E cut \in BOOLEAN :
       /\ (cut => aborted)
       /\ (aborted /\ done > 0 => cut)       \* asked for after the abort: ends at once
       /\ cutAny' = (cutAny \/ cut)
       /\ cutFirst' = IF done = 0 THEN cut ELSE cutFirst
  /\ done' = done + 1
  /\ UNCHANGED <<aborted, firstSurvived, reported>>

Report ==
  /\ reported = "none"
  /\ \/ done = Trials
     \/ (cutFirst /\ done = 1)
  /\ reported' = IF (IF TrackAll THEN cutAny ELSE cutFirst) THEN "unevaluated" ELSE "verdict"
  /\ UNCHANGED <<aborted, done, cutAny, cutFirst, firstSurvived>>

Next == Abort \/ RunTrial \/ Report

Spec == Init /\ [][Next]_vars /\ WF_vars(RunTrial) /\ WF_vars(Report)

\* A verdict is reported only when every trial behind it finished.
VerdictOnlyFromFinishedTrials == reported = "verdict" => ~cutAny

\* Every item is reported.
Reported == <>(reported # "none")
=============================================================================
