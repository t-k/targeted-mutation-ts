-------------------------- MODULE SharedWorkerSession --------------------------
\* The session of a project whose baseline shares one worker between test files (`isolate: false`), for one test file.
\* Trials run in workers of the file's own. A control run follows each in-worker trial. A test file may need state
\* that another test file leaves in the shared worker: its tests pass in the baseline and fail in their own worker.
\* One of the file's tests may reach the switches a different number of times in every run. A changed hit count then
\* does not say whether a trial changed the worker. The next worker first runs the file without a mutation: only a
\* difference in that run shows that the count varies by itself, and the stopped mutation goes back to the worker.
\* What a worker does not decide gets a fresh run, after a run of the same tests without the mutation.
\*
\* Assumption, as in InWorkerTrials: a changed worker shows in the control run, here as a changed count of a steady
\* test or as a failure. The runner compares steady tests exactly also once it knows the varying ones.
EXTENDS Naturals, FiniteSets

CONSTANTS
  Count, MaxRestarts, MaxProbes,
  ControlRuns,     \* a control run follows each in-worker trial
  CleanProbes,     \* a changed count is explained only by a clean run (FALSE: every changed count is accepted)
  LearnsVarying,   \* clean runs are used at all (FALSE: the behavior before the change)
  FreshControls    \* a fresh trial needs its tests to pass without the mutation

VARIABLES
  truth,       \* what each mutation deserves when its tests run in a clean worker
  dirties,     \* whether a mutation's trial changes the worker
  dependent,   \* whether the file needs state of another test file
  varies,      \* whether the file has a test with a varying hit count
  worker, known, probeDue, pending, fruitless, restarts, stopped,
  status, verdict,
  coincided    \* a clean run of a file with a varying test happened to repeat the baseline's count

constant == <<truth, dirties, dependent, varies>>
vars == <<truth, dirties, dependent, varies, worker, known, probeDue, pending, fruitless, restarts, stopped, status, verdict, coincided>>

Mutants == 1..Count
Results == {"killed", "survived"}

Init ==
  /\ truth \in [Mutants -> Results]
  /\ dirties \in [Mutants -> BOOLEAN]
  /\ dependent \in BOOLEAN
  /\ varies \in BOOLEAN
  /\ worker = "clean" /\ known = FALSE /\ probeDue = FALSE /\ pending = 0 /\ fruitless = 0
  /\ restarts = 0 /\ stopped = FALSE
  /\ status = [m \in Mutants |-> "planned"]
  /\ verdict = [m \in Mutants |-> "none"]
  /\ coincided = FALSE

\* A trial in a changed worker, or of tests that need another file, can show anything.
Outcomes(m, state) == IF state = "changed" \/ dependent THEN Results ELSE {truth[m]}

Decide(m, result) ==
  /\ status' = [status EXCEPT ![m] = "decided"]
  /\ verdict' = [verdict EXCEPT ![m] = result]

\* The control run passed and its counts are accepted. The worker goes on with the next mutation.
Accept(m) ==
  /\ \E result \in Outcomes(m, worker) : Decide(m, result)
  /\ worker' = IF dirties[m] THEN "changed" ELSE worker
  /\ UNCHANGED <<constant, known, probeDue, pending, fruitless, restarts, stopped, coincided>>

\* The control run differs. The worker is replaced; the mutation waits for a clean run or for a fresh run.
Replace(m, countOnly) ==
  LET ask == countOnly /\ LearnsVarying /\ fruitless < MaxProbes IN
  /\ status' = [status EXCEPT ![m] = "open"]
  /\ worker' = "clean"
  /\ restarts' = restarts + 1
  /\ stopped' = (restarts >= MaxRestarts)
  /\ probeDue' = ask
  /\ pending' = IF ask THEN m ELSE 0
  /\ UNCHANGED <<constant, known, fruitless, verdict, coincided>>

Trial(m) ==
  /\ ~stopped /\ ~probeDue /\ status[m] = "planned"
  /\ \E noise \in IF varies THEN BOOLEAN ELSE {FALSE} :
       LET changed == worker = "changed" \/ dirties[m] IN
       IF ~ControlRuns THEN Accept(m)
       ELSE IF dependent THEN Replace(m, FALSE)
       ELSE \/ changed /\ CleanProbes /\ Replace(m, FALSE)
            \/ changed /\ CleanProbes /\ Replace(m, TRUE)
            \/ changed /\ ~CleanProbes /\ Accept(m)
            \/ ~changed /\ noise /\ ~known /\ CleanProbes /\ Replace(m, TRUE)
            \/ ~changed /\ (~noise \/ known \/ ~CleanProbes) /\ Accept(m)

\* The first run of a new worker, without a mutation. A count that differs from the baseline varies by itself. The
\* stopped mutation returns to the worker and its stop does not count, but only when that explains its control run:
\* a changed worker shows in a steady test, whose count this run repeated.
Probe ==
  /\ probeDue /\ ~stopped
  /\ probeDue' = FALSE /\ pending' = 0
  /\ \E noise \in IF varies THEN BOOLEAN ELSE {FALSE} :
       /\ coincided' = (coincided \/ (varies /\ ~noise))
       /\ IF noise /\ ~known
         THEN /\ known' = TRUE /\ fruitless' = 0
              /\ IF dirties[pending]
                   THEN UNCHANGED <<status, restarts>>
                   ELSE /\ status' = [status EXCEPT ![pending] = "planned"]
                        /\ restarts' = restarts - 1
         ELSE /\ fruitless' = fruitless + 1
              /\ UNCHANGED <<known, status, restarts>>
  /\ UNCHANGED <<constant, worker, stopped, verdict>>

\* A fresh run in a worker of its own.
Fresh(m) ==
  /\ status[m] = "open" \/ (status[m] = "planned" /\ stopped)
  /\ ~(probeDue /\ ~stopped)
  /\ IF FreshControls /\ dependent THEN Decide(m, "unstable")
     ELSE \E result \in Outcomes(m, "clean") : Decide(m, result)
  /\ UNCHANGED <<constant, worker, known, probeDue, pending, fruitless, restarts, stopped, coincided>>

Done == \A m \in Mutants : status[m] = "decided"

Next == (\E m \in Mutants : Trial(m) \/ Fresh(m)) \/ Probe \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ worker \in {"clean", "changed"} /\ known \in BOOLEAN /\ probeDue \in BOOLEAN /\ stopped \in BOOLEAN
  /\ pending \in 0..Count /\ restarts \in 0..(MaxRestarts + 1) /\ fruitless \in 0..MaxProbes
  /\ status \in [Mutants -> {"planned", "open", "decided"}]
  /\ verdict \in [Mutants -> Results \cup {"none", "unstable"}]

\* No decided verdict comes from a changed worker or from tests that need another test file.
SoundVerdicts == \A m \in Mutants : verdict[m] \in Results => (~dependent /\ verdict[m] = truth[m])

\* Only a mutation that changes its worker costs the file one of its restarts. A varying count does not, unless the
\* clean run missed it. One more stop may be waiting for its clean run.
StopsHaveCauses == (~dependent /\ ~coincided) =>
  restarts <= Cardinality({m \in Mutants : dirties[m]}) + (IF probeDue THEN 1 ELSE 0)

\* Every mutation gets a verdict.
AllDecided == <>Done
================================================================================
