---------------------------- MODULE ParallelAbort ----------------------------
(* `inParallel` (src/in-parallel.mjs) runs each item's task in one of `Lanes` lanes. A task is a witness check:
   one trial of the suite, then, for a two-edit plan, one trial per edit (src/witness-contracts.mjs). The first
   SIGINT or SIGTERM aborts a shared signal at any moment (bin/tmt.mjs).

   Guard = TRUE is the implementation: a lane reads the signal in the same synchronous step in which it would
   start the next task, and skips the item once the signal is aborted; a trial reads it before it copies the
   project or spawns the runner. Sequential = TRUE runs the two single-edit trials of a pair one after the
   other. FALSE for either is the behaviour before the fix, kept to show that the properties fail there. *)
EXTENDS Naturals, FiniteSets

CONSTANTS N, Lanes, Guard, Sequential

Items == 1..N
LaneIds == 1..Lanes

VARIABLES next,          \* the next item a free lane takes
          phase,         \* item -> "pending", "first", "second", "pair", "done", "skipped"
          lane,          \* lane -> the item it is running, or 0
          aborted,       \* the shared signal
          lateTrial      \* a trial started after the signal was aborted

vars == <<next, phase, lane, aborted, lateTrial>>

Trials(p) == CASE p \in {"first", "second"} -> 1 [] p = "pair" -> 2 [] OTHER -> 0
RECURSIVE Sum(_)
Sum(S) == IF S = {} THEN 0 ELSE LET i == CHOOSE x \in S : TRUE IN Trials(phase[i]) + Sum(S \ {i})
Running == Sum(Items)

Init == next = 1 /\ phase = [i \in Items |-> "pending"] /\ lane = [l \in LaneIds |-> 0]
        /\ aborted = FALSE /\ lateTrial = FALSE

\* A free lane takes the next item: it skips it after an abort, or starts its first trial.
Take(l) == lane[l] = 0 /\ next <= N
           /\ next' = next + 1
           /\ (IF Guard /\ aborted
                THEN phase' = [phase EXCEPT ![next] = "skipped"] /\ UNCHANGED <<lane, lateTrial>>
                ELSE /\ phase' = [phase EXCEPT ![next] = "first"]
                     /\ lane' = [lane EXCEPT ![l] = next]
                     /\ lateTrial' = (lateTrial \/ aborted))
           /\ UNCHANGED aborted

\* The first trial ends. The task either ends or goes on with the single-edit trials of its pair.
\* Every item is a pair here: one-edit plans are the same model with the second step removed.
AfterFirst(l) == LET i == lane[l] IN
                 /\ i # 0 /\ phase[i] = "first"
                 /\ (IF Guard /\ aborted
                      THEN phase' = [phase EXCEPT ![i] = "done"] /\ lane' = [lane EXCEPT ![l] = 0]
                           /\ UNCHANGED lateTrial
                      ELSE /\ phase' = [phase EXCEPT ![i] = IF Sequential THEN "second" ELSE "pair"]
                           /\ lateTrial' = (lateTrial \/ aborted)
                           /\ UNCHANGED lane)
                 /\ UNCHANGED <<next, aborted>>

\* The remaining single-edit trial (or both of them, run side by side) ends, and so does the task.
Finish(l) == LET i == lane[l] IN
             /\ i # 0 /\ phase[i] \in {"second", "pair"}
             /\ phase' = [phase EXCEPT ![i] = "done"] /\ lane' = [lane EXCEPT ![l] = 0]
             /\ UNCHANGED <<next, aborted, lateTrial>>

Abort == ~aborted /\ aborted' = TRUE /\ UNCHANGED <<next, phase, lane, lateTrial>>

\* Every item has a result: the run ends here.
Done == (\A i \in Items : phase[i] \in {"done", "skipped"}) /\ UNCHANGED vars

Next == Abort \/ Done \/ \E l \in LaneIds : Take(l) \/ AfterFirst(l) \/ Finish(l)

Spec == Init /\ [][Next]_vars /\ \A l \in LaneIds : WF_vars(Take(l) \/ AfterFirst(l) \/ Finish(l))

TypeOK == /\ next \in 1..(N + 1)
          /\ phase \in [Items -> {"pending", "first", "second", "pair", "done", "skipped"}]
          /\ lane \in [LaneIds -> 0..N]
          /\ aborted \in BOOLEAN /\ lateTrial \in BOOLEAN

\* No trial starts once the signal is aborted: no new copy, no new runner.
NoTrialAfterAbort == ~lateTrial
\* At most `Lanes` trials run at once, whatever the plans look like.
WithinLimit == Running <= Lanes
\* Every item ends with a result, run or skipped: the report has no hole.
AllSettled == <>(\A i \in Items : phase[i] \in {"done", "skipped"})
=============================================================================
