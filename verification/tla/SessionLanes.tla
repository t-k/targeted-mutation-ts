---- MODULE SessionLanes ----
\* Vitest instances ("lanes") that one mutation session keeps open inside one temporary copy.
\* Every lane runs the project's globalSetup until it closes, numbers its workers from VITEST_POOL_ID = 1,
\* and shares the copy's TMT_WORKER_INDEX and --worker-env values. When the suite holds shared resources
\* (globalSetup, fileParallelism: false, or --worker-env), at most one lane may be open at any time.
\* A worker that stops is replaced in place (its lane closes before the new instance opens), so it never adds a lane.
\* Every lane has a pool of workers of its own. A round divides --concurrency workers over the lanes it uses
\* (staffLanes), and a fresh trial runs in one worker. With Staffed = FALSE each pool takes --concurrency workers,
\* as before 0.16, and a round of several lanes starts more of them together than --concurrency allows.
\* Mirrors laneLimits and staffLanes in src/standard-plan.mjs and the lane handling in src/standard-session.mjs.
EXTENDS Naturals, FiniteSets

CONSTANTS Concurrency, Shared, IsolatedTrials, MaxIds, Files, Staffed, Dynamic

\* workers[id]: how many workers the lane runs now.
VARIABLES open, nextId, phase, workers, queued

TrialLanes == IF Shared THEN 1 ELSE Concurrency
FreshLanes == IF ~Shared /\ ~IsolatedTrials /\ Concurrency > 1 THEN Concurrency ELSE 1
\* beside == oneByOne in the session: lane 0 is already a serial lane and is reused for fresh trials.
LaneZeroSerial == Concurrency = 1 \/ IsolatedTrials

Lanes == [id : 0..MaxIds, serial : BOOLEAN]
vars == <<open, nextId, phase, workers, queued>>
InitialQueue == IF Dynamic THEN Concurrency ELSE 0

RECURSIVE Sum(_, _)
Sum(f, ids) == IF ids = {} THEN 0 ELSE LET id == CHOOSE i \in ids : TRUE IN f[id] + Sum(f, ids \ {id})
Running == Sum(workers, 0..MaxIds)
Idle == Running = 0
Smaller(a, b) == IF a < b THEN a ELSE b
\* A pool runs no more workers than the lane has test files in the round; a serial lane runs one.
Most(l) == IF l.serial THEN 1 ELSE Smaller(Files, Concurrency)

TrialOpen == {l \in open : ~l.serial}
FreshOpen == {l \in open : l.serial}

Init == /\ open = {[id |-> 0, serial |-> FALSE]}
        /\ queued = InitialQueue
        /\ nextId = 1
        /\ phase = "warm"
        /\ workers = [id \in 0..MaxIds |-> 0]

\* inLanes: a further lane opens while fewer than `wanted` (at most TrialLanes) lanes are open; the session
\* counts every open lane here, fresh ones included (`wanted - lanes.length`), and uses them for in-worker trials.
OpenTrialLane ==
  /\ phase = "warm"
  /\ (Dynamic \/ Idle)
  /\ nextId <= MaxIds
  /\ Cardinality(open) < TrialLanes
  /\ open' = open \cup {[id |-> nextId, serial |-> FALSE]}
  /\ nextId' = nextId + 1
  /\ UNCHANGED <<phase, workers>>

\* One atomic pull reserves staff and removes a chunk. A completion can return work for a retry.
StartLaneRun ==
  /\ queued > 0
  /\ queued' = queued - 1
  /\ phase = "warm"
  /\ \E l \in open :
       /\ workers[l.id] = 0
       /\ \E staff \in 1..Most(l) :
            /\ IF Staffed THEN Running + staff <= Concurrency ELSE staff = Most(l)
            /\ workers' = [workers EXCEPT ![l.id] = staff]
  /\ UNCHANGED <<open, nextId, phase>>

StartRound ==
  /\ phase = "warm"
  /\ Idle
  /\ \E used \in SUBSET open :
       /\ used # {}
       /\ Cardinality(used) <= TrialLanes
       /\ \E staff \in [used -> 1..Concurrency] :
            /\ \A l \in used : IF Staffed THEN staff[l] <= Most(l) ELSE staff[l] = Most(l)
            /\ Staffed => Sum([id \in 0..MaxIds |-> IF \E l \in used : l.id = id THEN staff[CHOOSE l \in used : l.id = id] ELSE 0], 0..MaxIds) <= Concurrency
            /\ workers' = [id \in 0..MaxIds |-> IF \E l \in used : l.id = id THEN staff[CHOOSE l \in used : l.id = id] ELSE 0]
  /\ UNCHANGED <<open, nextId, phase>>

\* A lane ends its run on its own; the round is over when all have.
EndRun ==
  /\ \E id \in 0..MaxIds : workers[id] > 0 /\ workers' = [workers EXCEPT ![id] = 0]
  /\ UNCHANGED <<open, nextId, phase>>

StartFresh == /\ queued = 0 /\ phase = "warm" /\ Idle /\ phase' = "fresh" /\ UNCHANGED <<open, nextId, workers>>

\* A fresh trial or its control, in a serial lane or in lane 0 where that has a single worker anyway.
RunFresh ==
  /\ phase = "fresh"
  /\ \E l \in open : (l.serial \/ LaneZeroSerial) /\ workers[l.id] = 0 /\ workers' = [workers EXCEPT ![l.id] = 1]
  /\ UNCHANGED <<open, nextId, phase>>

\* acquireFreshLane: with shared resources the in-worker lanes are disposed before a serial lane opens.
OpenFreshLane ==
  /\ phase = "fresh"
  /\ nextId <= MaxIds
  /\ ~(LaneZeroSerial /\ TrialOpen # {})
  /\ Cardinality(FreshOpen) < FreshLanes
  /\ open' = (IF Shared THEN FreshOpen ELSE open) \cup {[id |-> nextId, serial |-> TRUE]}
  /\ nextId' = nextId + 1
  /\ UNCHANGED <<phase, workers>>

\* The extras step decides again with whatever lanes are open, reopening lane 0 if none is.
BackToWarm ==
  /\ phase = "fresh"
  /\ Idle
  /\ phase' = "warm"
  /\ open' = IF open = {} THEN {[id |-> 0, serial |-> FALSE]} ELSE open
  /\ UNCHANGED <<nextId, workers>>

Next ==
  \/ /\ OpenTrialLane \/ (~Dynamic /\ StartRound) \/ RunFresh \/ StartFresh \/ OpenFreshLane
     /\ UNCHANGED queued
  \/ /\ Dynamic
     /\ StartLaneRun
  \/ /\ EndRun
     /\ queued' \in IF Dynamic /\ phase = "warm" THEN {queued, queued + 1} ELSE {queued}
  \/ /\ BackToWarm
     /\ queued' = InitialQueue

Spec == Init /\ [][Next]_vars

TypeOK == queued \in 0..Concurrency /\ open \subseteq Lanes /\ nextId \in 1..(MaxIds + 1) /\ phase \in {"warm", "fresh"} /\ workers \in [0..MaxIds -> 0..Concurrency]
OneInstanceWhenShared == Shared => Cardinality(open) <= 1
TrialLanesBounded == Cardinality(TrialOpen) <= TrialLanes
FreshLanesBounded == Cardinality(FreshOpen) <= FreshLanes
WorkersBounded == Running <= Concurrency
====
