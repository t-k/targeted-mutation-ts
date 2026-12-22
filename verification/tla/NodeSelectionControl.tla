------------------------- MODULE NodeSelectionControl -------------------------
\* Trials of `--runner node` run only the test files that reach the edit, and stop at the first that fails. A file can
\* need what an earlier, unselected file leaves behind, and then fails without any help from the edit. The first
\* verdict that rests on a list of files is checked by one run of the list without an edit. Trials run beside each
\* other and share that run. Where it fails, the trial runs again with every file, and later trials do so at once.
EXTENDS Naturals

CONSTANTS
  Trials, Lists,
  Controls,   \* a failure is checked by a run without the edit (FALSE: the behavior before the change)
  Shared      \* trials with the same list share one control run

VARIABLES
  list,       \* the test files each trial selects
  killable,   \* whether the tests tell the trial's edit apart
  dependent,  \* the lists that fail without an edit when they run alone
  control,    \* what is known about each list
  runs,       \* how many control runs of each list were started
  phase, verdict

constant == <<list, killable, dependent>>
vars == <<list, killable, dependent, control, runs, phase, verdict>>

Init ==
  /\ list \in [Trials -> Lists]
  /\ killable \in [Trials -> BOOLEAN]
  /\ dependent \in SUBSET Lists
  /\ control = [l \in Lists |-> "none"]
  /\ runs = [l \in Lists |-> 0]
  /\ phase = [t \in Trials |-> "planned"]
  /\ verdict = [t \in Trials |-> "none"]

Go(t, next) == phase' = [phase EXCEPT ![t] = next]
Decide(t, result) == Go(t, "decided") /\ verdict' = [verdict EXCEPT ![t] = result]

\* The run of the selected files. A list that is known to fail is not tried.
Narrow(t) ==
  /\ phase[t] = "planned"
  /\ IF control[list[t]] = "fails" THEN Go(t, "full") /\ UNCHANGED verdict
     ELSE IF ~killable[t] /\ list[t] \notin dependent THEN Decide(t, "survived")
     ELSE IF ~Controls THEN Decide(t, "killed")
     ELSE Go(t, "failed") /\ UNCHANGED verdict
  /\ UNCHANGED <<constant, control, runs>>

\* The failed trial asks for the control of its list and starts it unless another trial has.
Ask(t) ==
  /\ phase[t] = "failed"
  /\ Go(t, "waiting")
  /\ IF Shared /\ control[list[t]] # "none" THEN UNCHANGED <<control, runs>>
     ELSE /\ control' = [control EXCEPT ![list[t]] = "running"]
          /\ runs' = [runs EXCEPT ![list[t]] = @ + 1]
  /\ UNCHANGED <<constant, verdict>>

Finish(l) ==
  /\ control[l] = "running"
  /\ control' = [control EXCEPT ![l] = IF l \in dependent THEN "fails" ELSE "passes"]
  /\ UNCHANGED <<constant, runs, phase, verdict>>

Answer(t) ==
  /\ phase[t] = "waiting" /\ control[list[t]] \in {"passes", "fails"}
  /\ IF control[list[t]] = "passes" THEN Decide(t, "killed") ELSE Go(t, "full") /\ UNCHANGED verdict
  /\ UNCHANGED <<constant, control, runs>>

\* Every file in the order of the baseline, which passed.
Full(t) ==
  /\ phase[t] = "full"
  /\ Decide(t, IF killable[t] THEN "killed" ELSE "survived")
  /\ UNCHANGED <<constant, control, runs>>

Done == \A t \in Trials : phase[t] = "decided"

Next ==
  \/ \E t \in Trials : Narrow(t) \/ Ask(t) \/ Answer(t) \/ Full(t)
  \/ \E l \in Lists : Finish(l)
  \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ control \in [Lists -> {"none", "running", "passes", "fails"}]
  /\ phase \in [Trials -> {"planned", "failed", "waiting", "full", "decided"}]
  /\ verdict \in [Trials -> {"none", "killed", "survived"}]

SoundVerdicts == \A t \in Trials :
  /\ verdict[t] = "killed" => killable[t]
  /\ verdict[t] = "survived" => ~killable[t]

OneControlPerList == \A l \in Lists : runs[l] <= 1

AllDecided == <>Done
================================================================================
