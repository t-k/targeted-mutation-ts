---------------------- MODULE PlaywrightTargetedSession ----------------------
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Tests, Mutants,
  HookConfigured,       \* `--after-failed-trial` is given
  HookOnControlFailure, \* a failed control run resets external state and runs once more
  ConfirmHookedKill,    \* a failure followed by a reset counts only when it repeats from the reset state
  IsolatedControl,      \* an isolated kill needs a passing run without the edit
  ReachedOnly           \* a failure in a test that never ran the edit is not a kill

None == "none"

\* Tests and mutants are interchangeable, and only invariants are checked, so TLC may merge permuted states.
Symmetry == Permutations(Tests) \cup Permutations(Mutants)

VARIABLES
  stage,           \* "boot" | "baseline" | "trials" | "done"
  currentTest,     \* None or t \in Tests during baseline
  doneTests,       \* subset of Tests completed in baseline
  serverStatic,    \* [m \in Mutants -> BOOLEAN] hit during server boot
  serverReach,     \* [t \in Tests -> SUBSET Mutants]
  browserPending,  \* SUBSET Mutants in current browser document before binding flush
  browserFlushed,  \* [t \in Tests -> SUBSET Mutants] flushed via exposeBinding / frame harvest
  activeMutant,    \* None or m \in Mutants during warm trial
  trialStep,       \* "idle" | "rerun" | "control"
  trialOutcome,    \* "none" | "pass" | "fail": the run that decides the active mutant
  trialReached,    \* BOOLEAN: the failing test of that run evaluated the edit
  serverDirty,     \* BOOLEAN: persistent webServer state is currently polluted
  lethal,          \* SUBSET Mutants: edits whose tests fail on clean state (unknown to the session)
  externalDirty,   \* BOOLEAN: state outside the server (a database) is polluted; a restart keeps it
  visible,         \* BOOLEAN: the active mutant's tests notice that pollution
  controlRetried,  \* BOOLEAN: the active mutant's control run was already repeated after a reset
  dirtObserved,    \* BOOLEAN: a control run saw external pollution that nothing has reset since
  queued,          \* SUBSET Mutants: left by the warm session for an isolated run at the end
  killReached,     \* [m \in Mutants -> BOOLEAN]: the failing test of the kill evaluated the edit
  settled,         \* [m \in Mutants -> "open" | "unreached" | "killed" | "survived" | "unstable"]
  settledVia       \* [m \in Mutants -> "none" | "coverage" | "warm" | "isolated"]

vars == <<
  stage, currentTest, doneTests, serverStatic, serverReach,
  browserPending, browserFlushed, activeMutant, trialStep,
  trialOutcome, trialReached, serverDirty, lethal, externalDirty, visible,
  controlRetried, dirtObserved, queued, killReached, settled, settledVia
>>

\* Variables only the trial stage changes, and those only the boot and baseline stages change.
trialVars == <<
  activeMutant, trialStep, trialOutcome, trialReached, serverDirty, lethal, externalDirty, visible,
  controlRetried, dirtObserved, queued, killReached, settled, settledVia
>>
baselineVars == <<
  stage, currentTest, doneTests, serverStatic, serverReach, browserPending, browserFlushed
>>

TotalReached(m) ==
  {t \in Tests : m \in serverReach[t] \/ m \in browserFlushed[t]}

Init ==
  /\ stage = "boot"
  /\ currentTest = None
  /\ doneTests = {}
  /\ serverStatic = [m \in Mutants |-> FALSE]
  /\ serverReach = [t \in Tests |-> {}]
  /\ browserPending = {}
  /\ browserFlushed = [t \in Tests |-> {}]
  /\ activeMutant = None
  /\ trialStep = "idle"
  /\ trialOutcome = "none"
  /\ trialReached = FALSE
  /\ serverDirty = FALSE
  /\ lethal \in SUBSET Mutants
  /\ externalDirty = FALSE
  /\ visible = FALSE
  /\ controlRetried = FALSE
  /\ dirtObserved = FALSE
  /\ queued = {}
  /\ killReached = [m \in Mutants |-> FALSE]
  /\ settled = [m \in Mutants |-> "open"]
  /\ settledVia = [m \in Mutants |-> "none"]

\* Server module load before any test runs.
BootServerHit(m) ==
  /\ stage = "boot"
  /\ currentTest = None
  /\ serverStatic' = [serverStatic EXCEPT ![m] = TRUE]
  /\ UNCHANGED <<stage, currentTest, doneTests, serverReach, browserPending, browserFlushed,
                 trialVars>>

FinishBoot ==
  /\ stage = "boot"
  /\ stage' = "baseline"
  /\ UNCHANGED <<currentTest, doneTests, serverStatic, serverReach, browserPending, browserFlushed,
                 trialVars>>

BeginBaselineTest(t) ==
  /\ stage = "baseline"
  /\ currentTest = None
  /\ t \notin doneTests
  /\ browserPending = {}
  /\ currentTest' = t
  /\ UNCHANGED <<stage, doneTests, serverStatic, serverReach, browserPending, browserFlushed,
                 trialVars>>

RecordServerHit(m) ==
  /\ stage = "baseline"
  /\ currentTest \in Tests
  /\ serverReach' = [serverReach EXCEPT ![currentTest] = @ \cup {m}]
  /\ UNCHANGED <<stage, currentTest, doneTests, serverStatic, browserPending, browserFlushed,
                 trialVars>>

RecordBrowserHit(m) ==
  /\ stage = "baseline"
  /\ currentTest \in Tests
  /\ browserPending' = browserPending \cup {m}
  /\ UNCHANGED <<stage, currentTest, doneTests, serverStatic, serverReach, browserFlushed,
                 trialVars>>

\* Browser navigation flushes pending document observations via exposeBinding/pagehide before new document loads.
BrowserNavigate ==
  /\ stage = "baseline"
  /\ currentTest \in Tests
  /\ browserFlushed' = [browserFlushed EXCEPT ![currentTest] = @ \cup browserPending]
  /\ browserPending' = {}
  /\ UNCHANGED <<stage, currentTest, doneTests, serverStatic, serverReach,
                 trialVars>>

EndBaselineTest ==
  /\ stage = "baseline"
  /\ currentTest \in Tests
  /\ browserFlushed' = [browserFlushed EXCEPT ![currentTest] = @ \cup browserPending]
  /\ browserPending' = {}
  /\ doneTests' = doneTests \cup {currentTest}
  /\ currentTest' = None
  /\ UNCHANGED <<stage, serverStatic, serverReach,
                 trialVars>>

StartTrials ==
  /\ stage = "baseline"
  /\ currentTest = None
  /\ doneTests = Tests
  /\ stage' = "trials"
  /\ UNCHANGED <<currentTest, doneTests, serverStatic, serverReach, browserPending, browserFlushed,
                 trialVars>>

\* A mutant with zero server-boot, server-test, and browser-test hits is immediately settled as unreached.
MarkUnreached(m) ==
  /\ stage = "trials"
  /\ trialStep = "idle"
  /\ settled[m] = "open"
  /\ ~serverStatic[m]
  /\ TotalReached(m) = {}
  /\ settled' = [settled EXCEPT ![m] = "unreached"]
  /\ settledVia' = [settledVia EXCEPT ![m] = "coverage"]
  /\ UNCHANGED <<baselineVars, activeMutant, trialStep, trialOutcome, trialReached, serverDirty, lethal,
                 externalDirty, visible, controlRetried, dirtObserved, queued, killReached>>

\* A run with the edit fails when the edit breaks its tests, or when they notice pollution left by earlier runs.
\* Pollution is assumed to stay until a reset: a failing run does not clean up what made it fail.
Outcome(fails) == IF fails THEN "fail" ELSE "pass"
CountsAsKill(reached) == reached \/ ~ReachedOnly

\* Warm trial run for a request/browser-scoped reached mutant. The reset hook follows a failed run only, so a run
\* that passes can leave external pollution (`dirties`) behind for a later mutant.
StartWarmTrial(m, sees, corrupts, dirties, reached) ==
  /\ stage = "trials"
  /\ trialStep = "idle"
  /\ ~serverDirty
  /\ settled[m] = "open"
  /\ m \notin queued
  /\ ~serverStatic[m]
  /\ TotalReached(m) /= {}
  /\ LET fails == m \in lethal \/ (externalDirty /\ sees)
         reset == fails /\ HookConfigured
     IN /\ (reached => fails)
        /\ trialOutcome' = Outcome(fails)
        /\ trialStep' = IF reset /\ ConfirmHookedKill THEN "rerun" ELSE "control"
        /\ externalDirty' = (~reset /\ (externalDirty \/ dirties))
        /\ dirtObserved' = (~reset /\ dirtObserved)
  /\ activeMutant' = m
  /\ trialReached' = reached
  /\ visible' = sees
  /\ controlRetried' = FALSE
  /\ serverDirty' = corrupts
  /\ UNCHANGED <<baselineVars, lethal, queued, killReached, settled, settledVia>>

\* The failed trial again, from the state the hook has just reset. Its outcome replaces the first one.
RerunWarmTrial(corrupts, dirties, reached) ==
  /\ stage = "trials"
  /\ trialStep = "rerun"
  /\ LET fails == activeMutant \in lethal \/ serverDirty \/ (externalDirty /\ visible)
     IN /\ (reached => fails)
        /\ trialOutcome' = Outcome(fails)
        /\ externalDirty' = (~fails /\ (externalDirty \/ dirties))
  /\ trialReached' = reached
  /\ trialStep' = "control"
  /\ serverDirty' = (serverDirty \/ corrupts)
  /\ UNCHANGED <<baselineVars, activeMutant, lethal, visible, controlRetried, dirtObserved, queued,
                 killReached, settled, settledVia>>

ControlOk == ~serverDirty /\ ~(externalDirty /\ visible)

\* Post-trial control with activeMutant = None passes only when nothing its tests notice is polluted.
ControlPass ==
  /\ stage = "trials"
  /\ trialStep = "control"
  /\ ControlOk
  /\ LET m == activeMutant
         inconclusive == trialOutcome = "fail" /\ ~CountsAsKill(trialReached)
     IN IF inconclusive
        THEN /\ queued' = queued \cup {m}
             /\ UNCHANGED <<settled, settledVia, killReached>>
        ELSE /\ settled' = [settled EXCEPT ![m] = IF trialOutcome = "fail" THEN "killed" ELSE "survived"]
             /\ settledVia' = [settledVia EXCEPT ![m] = "warm"]
             /\ killReached' = [killReached EXCEPT ![m] = trialReached]
             /\ UNCHANGED queued
  /\ activeMutant' = None
  /\ trialStep' = "idle"
  /\ UNCHANGED <<baselineVars, trialOutcome, trialReached, serverDirty, lethal, externalDirty, visible,
                 controlRetried, dirtObserved>>

\* A failed control resets external state too (the trial itself may have passed) and runs once more.
ControlRetry ==
  /\ stage = "trials"
  /\ trialStep = "control"
  /\ ~ControlOk
  /\ HookConfigured /\ HookOnControlFailure /\ ~controlRetried
  /\ controlRetried' = TRUE
  /\ externalDirty' = FALSE
  /\ dirtObserved' = FALSE
  /\ UNCHANGED <<baselineVars, activeMutant, trialStep, trialOutcome, trialReached, serverDirty, lethal,
                 visible, queued, killReached, settled, settledVia>>

\* The control still fails: discard the warm verdict and restart the server, which keeps external state.
ControlFail ==
  /\ stage = "trials"
  /\ trialStep = "control"
  /\ ~ControlOk
  /\ ~HookConfigured \/ ~HookOnControlFailure \/ controlRetried
  /\ dirtObserved' = (externalDirty /\ visible)
  /\ queued' = queued \cup {activeMutant}
  /\ serverDirty' = FALSE
  /\ activeMutant' = None
  /\ trialStep' = "idle"
  /\ UNCHANGED <<baselineVars, trialOutcome, trialReached, lethal, externalDirty, visible, controlRetried,
                 killReached, settled, settledVia>>

\* Every run starts a fresh server: the trial, its repetition after a reset, and the run without the edit that a
\* kill needs. A server-static mutant cannot be toggled at request time, so it is only ever decided here.
RunIsolated(m, sees, dirties, reached) ==
  /\ stage = "trials"
  /\ trialStep = "idle"
  /\ settled[m] = "open"
  /\ serverStatic[m] \/ m \in queued
  /\ LET firstFails == m \in lethal \/ (externalDirty /\ sees)
         reset == firstFails /\ HookConfigured
         repeated == reset /\ ConfirmHookedKill
         fails == IF repeated THEN m \in lethal ELSE firstFails
         after == IF repeated THEN ~fails /\ dirties ELSE ~reset /\ (externalDirty \/ dirties)
         controlOk == ~IsolatedControl \/ ~(after /\ sees)
         verdict == IF ~fails THEN "survived"
                    ELSE IF CountsAsKill(reached) /\ controlOk THEN "killed" ELSE "unstable"
     IN /\ (reached => fails)
        /\ settled' = [settled EXCEPT ![m] = verdict]
        /\ killReached' = [killReached EXCEPT ![m] = reached]
        /\ externalDirty' = after
        /\ dirtObserved' = (~reset /\ dirtObserved)
  /\ settledVia' = [settledVia EXCEPT ![m] = "isolated"]
  /\ queued' = queued \ {m}
  /\ serverDirty' = FALSE
  /\ UNCHANGED <<baselineVars, activeMutant, trialStep, trialOutcome, trialReached, lethal, visible, controlRetried>>

FinishCampaign ==
  /\ stage = "trials"
  /\ trialStep = "idle"
  /\ \A m \in Mutants : settled[m] /= "open"
  /\ stage' = "done"
  /\ UNCHANGED <<currentTest, doneTests, serverStatic, serverReach, browserPending, browserFlushed,
                 trialVars>>

Next ==
  \/ \E m \in Mutants : BootServerHit(m)
  \/ FinishBoot
  \/ \E t \in Tests : BeginBaselineTest(t)
  \/ \E m \in Mutants : RecordServerHit(m)
  \/ \E m \in Mutants : RecordBrowserHit(m)
  \/ BrowserNavigate
  \/ EndBaselineTest
  \/ StartTrials
  \/ \E m \in Mutants : MarkUnreached(m)
  \/ \E m \in Mutants, sees, dirties, reached \in BOOLEAN : RunIsolated(m, sees, dirties, reached)
  \/ \E m \in Mutants, sees, corrupts, dirties, reached \in BOOLEAN : StartWarmTrial(m, sees, corrupts, dirties, reached)
  \/ \E corrupts, dirties, reached \in BOOLEAN : RerunWarmTrial(corrupts, dirties, reached)
  \/ ControlPass
  \/ ControlRetry
  \/ ControlFail
  \/ FinishCampaign

Spec == Init /\ [][Next]_vars

\* Invariants
SingleActiveOwner ==
  /\ currentTest \in Tests \cup {None}
  /\ (currentTest /= None) => (stage = "baseline" /\ activeMutant = None)
  /\ (browserPending /= {}) => (stage = "baseline" /\ currentTest \in Tests)

NoLostBrowserObservations ==
  (stage \in {"trials", "done"}) => (browserPending = {})

ServerStaticNeverWarm ==
  \A m \in Mutants : serverStatic[m] => (settledVia[m] \notin {"warm", "coverage"})

UnreachedIsTrulyUnreached ==
  \A m \in Mutants :
    (settled[m] = "unreached") => (~serverStatic[m] /\ TotalReached(m) = {})

CleanIdleServer ==
  (stage = "trials" /\ trialStep = "idle") => (~serverDirty /\ activeMutant = None)

AllSettledWhenDone ==
  (stage = "done") => (\A m \in Mutants : settled[m] \in {"unreached", "killed", "survived", "unstable"})

\* A kill is the edit's doing, never pollution an earlier mutant left outside the server.
KilledMeansCaused ==
  \A m \in Mutants : (settled[m] = "killed") => (m \in lethal)

KillNamesReachedTest ==
  \A m \in Mutants : (settled[m] = "killed") => killReached[m]

\* With a hook, pollution that a control run noticed does not reach the next mutant.
ObservedDirtIsReset ==
  (HookConfigured /\ trialStep = "idle") => ~dirtObserved
=============================================================================
