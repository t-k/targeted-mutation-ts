---------------------------- MODULE SessionExtras ----------------------------
\* The session runs its planned trials while the focused analysis records comparisons. The analysis then names its
\* threshold trials, and the session runs them through shift switches. The list is written once, when the analysis
\* has planned, ended early or failed. A session that the caller aborts never reports.
EXTENDS Naturals, FiniteSets

CONSTANTS Extras, Fault

VARIABLES focused, reply, list, session, results

Init == reply = "pending" /\ focused = "preparing" /\ list = "absent" /\ session = "trials" /\ results = {}

\* The focused analysis plans its trials and names the ones a shift can run.
Plan == focused = "preparing" /\ focused' = "planned" /\ reply' = "ready" /\ list' = "written" /\ UNCHANGED <<session, results>>

\* The analysis ends in its preparation: an empty list is written and the caller decides whether to stop the session.
EndEarly == focused = "preparing" /\ focused' = "ended" /\ reply' = "ready" /\ list' = "empty" /\ UNCHANGED <<session, results>>

Fail ==
  /\ focused = "preparing" /\ focused' = "failed"
  /\ reply' = IF Fault = "FailedAsEmpty" THEN "ready" ELSE "failed"
  /\ list' = "empty"
  /\ UNCHANGED <<session, results>>

FailedIsDistinct == (focused = "failed") <=> (reply = "failed")

Abort == focused = "ended" /\ session \in {"trials", "waiting"} /\ session' = "aborted" /\ UNCHANGED <<focused, reply, list, results>>

FinishTrials == session = "trials" /\ session' = "waiting" /\ UNCHANGED <<focused, reply, list, results>>

\* The session reads the list only when it is complete.
Read ==
  /\ session = "waiting" /\ reply # "pending"
  /\ session' = IF reply = "failed" THEN "aborted" ELSE IF list = "written" THEN "extras" ELSE "complete"
  /\ UNCHANGED <<focused, reply, list, results>>

RunExtra(e) == session = "extras" /\ e \notin results /\ results' = results \cup {e} /\ UNCHANGED <<focused, reply, list, session>>

Complete == session = "extras" /\ results = Extras /\ session' = "complete" /\ UNCHANGED <<focused, reply, list, results>>

Next == (session \in {"complete", "aborted"} /\ UNCHANGED <<focused, reply, list, session, results>>) \/ Plan \/ EndEarly \/ Fail \/ Abort \/ FinishTrials \/ Read \/ Complete \/ \E e \in Extras : RunExtra(e)

vars == <<focused, reply, list, session, results>>
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

\* Extra trials run only for a list the analysis planned.
ExtrasNeedAPlan == results # {} => focused = "planned"

\* A complete session ran every listed extra, or had none to run.
CompleteMeansAll == session = "complete" => (reply = "ready" /\ (results = Extras \/ list = "empty"))

\* The session never waits forever: it completes or is aborted.
Ends == <>(session \in {"complete", "aborted"})
===============================================================================
