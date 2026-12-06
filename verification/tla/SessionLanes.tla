---- MODULE SessionLanes ----
\* Vitest instances ("lanes") that one mutation session keeps open inside one temporary copy.
\* Every lane runs the project's globalSetup until it closes, numbers its workers from VITEST_POOL_ID = 1,
\* and shares the copy's TMT_WORKER_INDEX and --worker-env values. When the suite holds shared resources
\* (globalSetup, fileParallelism: false, or --worker-env), at most one lane may be open at any time.
\* A worker that stops is replaced in place (its lane closes before the new instance opens), so it never adds a lane.
\* Mirrors laneLimits in src/standard-plan.mjs and the lane handling in src/standard-session.mjs.
EXTENDS Naturals, FiniteSets

CONSTANTS Concurrency, Shared, IsolatedTrials, MaxIds

VARIABLES open, nextId, phase

TrialLanes == IF Shared THEN 1 ELSE Concurrency
FreshLanes == IF ~Shared /\ ~IsolatedTrials /\ Concurrency > 1 THEN Concurrency ELSE 1
\* beside == oneByOne in the session: lane 0 is already a serial lane and is reused for fresh trials.
LaneZeroSerial == Concurrency = 1 \/ IsolatedTrials

Lanes == [id : 0..MaxIds, serial : BOOLEAN]
vars == <<open, nextId, phase>>

TrialOpen == {l \in open : ~l.serial}
FreshOpen == {l \in open : l.serial}

Init == /\ open = {[id |-> 0, serial |-> FALSE]}
        /\ nextId = 1
        /\ phase = "warm"

\* inLanes: a further lane opens while fewer than `wanted` (at most TrialLanes) lanes are open; the session
\* counts every open lane here, fresh ones included (`wanted - lanes.length`), and uses them for in-worker trials.
OpenTrialLane ==
  /\ phase = "warm"
  /\ nextId <= MaxIds
  /\ Cardinality(open) < TrialLanes
  /\ open' = open \cup {[id |-> nextId, serial |-> FALSE]}
  /\ nextId' = nextId + 1
  /\ UNCHANGED phase

StartFresh == /\ phase = "warm" /\ phase' = "fresh" /\ UNCHANGED <<open, nextId>>

\* acquireFreshLane: with shared resources the in-worker lanes are disposed before a serial lane opens.
OpenFreshLane ==
  /\ phase = "fresh"
  /\ nextId <= MaxIds
  /\ ~(LaneZeroSerial /\ TrialOpen # {})
  /\ Cardinality(FreshOpen) < FreshLanes
  /\ open' = (IF Shared THEN FreshOpen ELSE open) \cup {[id |-> nextId, serial |-> TRUE]}
  /\ nextId' = nextId + 1
  /\ UNCHANGED phase

\* The extras step decides again with whatever lanes are open, reopening lane 0 if none is.
BackToWarm ==
  /\ phase = "fresh"
  /\ phase' = "warm"
  /\ open' = IF open = {} THEN {[id |-> 0, serial |-> FALSE]} ELSE open
  /\ UNCHANGED nextId

Next == OpenTrialLane \/ StartFresh \/ OpenFreshLane \/ BackToWarm

Spec == Init /\ [][Next]_vars

TypeOK == open \subseteq Lanes /\ nextId \in 1..(MaxIds + 1) /\ phase \in {"warm", "fresh"}
OneInstanceWhenShared == Shared => Cardinality(open) <= 1
TrialLanesBounded == Cardinality(TrialOpen) <= TrialLanes
FreshLanesBounded == Cardinality(FreshOpen) <= FreshLanes
====
