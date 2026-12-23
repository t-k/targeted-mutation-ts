------------------------- MODULE NodePersistentSession -------------------------
\* Trials of `--runner node` inside processes that stay alive. Each lane keeps one process. It loads the test files
\* again for every run, switches one mutation on, waits until every test of the files has settled, switches the
\* mutation off and runs the same files again (the control run). Only a trial with a clean control run is accepted. A
\* process that is not known to be clean is replaced, and the mutation goes to a run in processes of its own.
\*
\* A module that every run of a process shares (an installed package, a global) can keep what an earlier run stored
\* and hide a mutation, although the control run passes. Such a file is known, and a survivor of it is accepted only
\* from the first run of a process.
\*
\* A mutation can also make its trial change a global. The files pass all the same, and the change hides later mutations
\* from them. The process notices this after the trial, and the lane gets a new one. (Files that change globals without
\* a mutation never run here.)
\*
\* Assumption, as in InWorkerTrials: a changed process shows in the control run (a failure or a changed hit count).
EXTENDS Naturals, FiniteSets

CONSTANTS
  Mutants, Lanes,
  MaxTrials,          \* trials a process runs before it is replaced, to bound its heap
  MaxStrikes,         \* failed control runs in a row after which the files leave the shared processes for good
  ControlRuns,        \* a control run follows each trial
  SwitchesOff,        \* the mutation is switched off after its trial (FALSE: it stays on)
  AwaitsSubtests,     \* a run ends when its last test has settled (FALSE: with the function that started them)
  ConfirmsSurvivors,  \* a survivor of files that share modules needs the first run of a process
  NoticesGlobals      \* a trial that changed a global does not count, and its process is replaced

VARIABLES
  \* The project: what a run in processes of its own says, and how a trial behaves.
  killable,     \* the mutations that the tests tell apart
  dirties,      \* the mutations whose trial changes the process
  late,         \* the mutations whose failure comes from a test that nothing awaited
  hides,        \* the files share a module that can hide a mutation from every run but the first of a process
  stains,       \* the mutations whose trial changes a global that no test looks at
  rerunnable,   \* the files pass when they run again in the same process
  \* The lanes.
  phase, job, active, changed, trials, first, seen, open, stained,
  \* The session.
  strikes, status, verdict

project == <<killable, dirties, late, hides, stains, rerunnable>>
lane == <<phase, job, active, changed, trials, first, seen, open, stained>>
vars == <<project, lane, strikes, status, verdict>>

None == "none"
Results == {"killed", "survived"}

Init ==
  /\ killable \in SUBSET Mutants
  /\ dirties \in SUBSET Mutants
  \* Makes no difference where runs wait for every test.
  /\ late \in IF AwaitsSubtests THEN {{}} ELSE SUBSET killable
  /\ hides \in BOOLEAN
  \* One is enough: its process is replaced before another one could add to it.
  /\ stains \in {{}} \cup {{m} : m \in Mutants}
  /\ rerunnable \in BOOLEAN
  /\ phase = [l \in Lanes |-> "idle"]
  /\ job = [l \in Lanes |-> None]
  /\ active = [l \in Lanes |-> None]
  /\ changed = [l \in Lanes |-> FALSE]
  /\ trials = [l \in Lanes |-> 0]
  /\ first = [l \in Lanes |-> TRUE]
  /\ seen = [l \in Lanes |-> None]
  /\ open = [l \in Lanes |-> FALSE]
  /\ stained = [l \in Lanes |-> FALSE]
  /\ strikes = 0
  /\ status = [m \in Mutants |-> "planned"]
  /\ verdict = [m \in Mutants |-> None]

Denied == strikes >= MaxStrikes

\* A new process in the lane. Nothing of the old one is left.
Fresh(l) ==
  /\ active' = [active EXCEPT ![l] = None]
  /\ changed' = [changed EXCEPT ![l] = FALSE]
  /\ trials' = [trials EXCEPT ![l] = 0]
  /\ first' = [first EXCEPT ![l] = TRUE]
  /\ open' = [open EXCEPT ![l] = FALSE]
  /\ stained' = [stained EXCEPT ![l] = FALSE]

Leave(l) ==
  /\ phase' = [phase EXCEPT ![l] = "idle"]
  /\ job' = [job EXCEPT ![l] = None]
  /\ seen' = [seen EXCEPT ![l] = None]

Take(l, m) ==
  /\ phase[l] = "idle" /\ status[m] = "planned" /\ ~Denied
  /\ phase' = [phase EXCEPT ![l] = "trial"]
  /\ job' = [job EXCEPT ![l] = m]
  /\ active' = [active EXCEPT ![l] = IF SwitchesOff \/ @ = None THEN m ELSE @]
  /\ status' = [status EXCEPT ![m] = "running"]
  /\ UNCHANGED <<project, changed, trials, first, seen, open, stained, strikes, verdict>>

\* What a run shows with mutation `a` on, once all its tests have settled.
Shown(l, a) ==
  IF changed[l] \/ (~first[l] /\ ~rerunnable) THEN Results
  ELSE IF a = None \/ a \notin killable THEN {"survived"}
  ELSE IF stained[l] \/ (hides /\ ~first[l]) THEN Results
  ELSE {"killed"}

Trial(l) ==
  LET a == active[l] IN
  /\ phase[l] = "trial"
  /\ \/ /\ AwaitsSubtests \/ a \notin late
        /\ \E result \in Shown(l, a) : seen' = [seen EXCEPT ![l] = result]
        /\ UNCHANGED open
     \* The run is over before the test that would have failed.
     \/ /\ ~AwaitsSubtests /\ a \in late
        /\ seen' = [seen EXCEPT ![l] = "survived"]
        /\ open' = [open EXCEPT ![l] = TRUE]
  /\ phase' = [phase EXCEPT ![l] = IF ControlRuns THEN "control" ELSE "judge"]
  /\ changed' = [changed EXCEPT ![l] = @ \/ a \in dirties]
  /\ stained' = [stained EXCEPT ![l] = @ \/ a \in stains]
  /\ trials' = [trials EXCEPT ![l] = @ + 1]
  /\ active' = [active EXCEPT ![l] = IF SwitchesOff THEN None ELSE @]
  /\ UNCHANGED <<project, job, first, strikes, status, verdict>>

\* The process ends, hangs, or does what only a process of its own allows. It is replaced, and nothing it said counts.
\* This is no strike: the files have shown that they pass twice in one process, so the edit is to blame.
Break(l) ==
  /\ phase[l] \in {"trial", "control"}
  /\ status' = [status EXCEPT ![job[l]] = "isolated"]
  /\ Fresh(l) /\ Leave(l)
  /\ UNCHANGED <<project, strikes, verdict>>

\* A test left open by the trial can fail during the control run, or after it.
ControlFails(l) ==
  \/ changed[l] \/ ~rerunnable
  \/ (active[l] # None /\ active[l] \in killable)

NeedsConfirmation(l) == ConfirmsSurvivors /\ hides /\ seen[l] = "survived" /\ ~first[l]

\* Such a trial leaves only Break.
Noticed(l) == NoticesGlobals /\ stained[l]

FailedControl(l) ==
  /\ phase[l] = "control" /\ ~Noticed(l) /\ ~NeedsConfirmation(l)
  /\ ControlFails(l) \/ open[l]
  /\ status' = [status EXCEPT ![job[l]] = "isolated"]
  /\ strikes' = IF Denied THEN strikes ELSE strikes + 1
  /\ Fresh(l) /\ Leave(l)
  /\ UNCHANGED <<project, verdict>>

PassedControl(l) ==
  /\ phase[l] = "control" /\ ~Noticed(l) /\ ~NeedsConfirmation(l) /\ ~ControlFails(l)
  /\ phase' = [phase EXCEPT ![l] = "judge"]
  /\ UNCHANGED <<project, job, active, changed, trials, first, seen, open, stained, strikes, status, verdict>>

\* The same mutation again, in the first run of a new process. The old one needs no control run any more.
Confirm(l) ==
  /\ phase[l] \in {"control", "judge"} /\ NeedsConfirmation(l) /\ ~Noticed(l)
  /\ changed' = [changed EXCEPT ![l] = FALSE]
  /\ trials' = [trials EXCEPT ![l] = 0]
  /\ first' = [first EXCEPT ![l] = TRUE]
  /\ open' = [open EXCEPT ![l] = FALSE]
  /\ stained' = [stained EXCEPT ![l] = FALSE]
  /\ active' = [active EXCEPT ![l] = job[l]]
  /\ seen' = [seen EXCEPT ![l] = None]
  /\ phase' = [phase EXCEPT ![l] = "trial"]
  /\ UNCHANGED <<project, job, strikes, status, verdict>>

Accept(l) ==
  /\ phase[l] = "judge" /\ ~NeedsConfirmation(l)
  /\ status' = [status EXCEPT ![job[l]] = "decided"]
  /\ verdict' = [verdict EXCEPT ![job[l]] = seen[l]]
  /\ strikes' = IF Denied THEN strikes ELSE 0
  /\ Leave(l)
  /\ IF trials[l] >= MaxTrials THEN Fresh(l)
     ELSE /\ first' = [first EXCEPT ![l] = FALSE]
          /\ open' = [open EXCEPT ![l] = FALSE]
          /\ UNCHANGED <<active, changed, trials, stained>>
  /\ UNCHANGED project

\* A run in processes of its own, from a copy of the project of its own.
Isolated(m) ==
  /\ status[m] = "isolated" \/ (status[m] = "planned" /\ Denied)
  /\ status' = [status EXCEPT ![m] = "decided"]
  /\ verdict' = [verdict EXCEPT ![m] = IF m \in killable THEN "killed" ELSE "survived"]
  /\ UNCHANGED <<project, lane, strikes>>

Done == \A m \in Mutants : status[m] = "decided"

Next ==
  \/ \E l \in Lanes : \/ \E m \in Mutants : Take(l, m)
                      \/ Trial(l) \/ Break(l) \/ FailedControl(l) \/ PassedControl(l) \/ Confirm(l) \/ Accept(l)
  \/ \E m \in Mutants : Isolated(m)
  \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ phase \in [Lanes -> {"idle", "trial", "control", "judge"}]
  /\ job \in [Lanes -> Mutants \cup {None}]
  /\ active \in [Lanes -> Mutants \cup {None}]
  /\ changed \in [Lanes -> BOOLEAN] /\ first \in [Lanes -> BOOLEAN] /\ open \in [Lanes -> BOOLEAN]
  /\ stained \in [Lanes -> BOOLEAN]
  /\ seen \in [Lanes -> Results \cup {None}]
  /\ strikes \in 0..MaxStrikes
  /\ status \in [Mutants -> {"planned", "running", "isolated", "decided"}]
  /\ verdict \in [Mutants -> Results \cup {None}]

\* Every verdict is the one that a run in processes of its own gives.
SoundVerdicts == \A m \in Mutants : verdict[m] # None => (verdict[m] = "killed") = (m \in killable)

\* A lane that waits for work holds a process as good as new: no mutation on, no trace of one, no test still running.
IdleLanesAreClean == \A l \in Lanes : phase[l] = "idle" => active[l] = None /\ ~changed[l] /\ ~open[l] /\ ~stained[l]

\* No mutation is on while the control run decides about the process.
ControlIsUnmutated == \A l \in Lanes : phase[l] \in {"control", "judge"} => active[l] = None

HeapIsBounded == \A l \in Lanes : trials[l] <= MaxTrials

\* Two lanes never run the same mutation.
OneLanePerMutant == \A k, l \in Lanes : k # l /\ job[k] # None => job[k] # job[l]

AllDecided == <>Done
================================================================================
