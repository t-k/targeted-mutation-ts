-------------------------- MODULE BatchedControls --------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Count, MaxBatch, MaxRestarts, CommitBeforeControl, PartialAccept,
          StuckMidBatchCommit, ResidueHeals, HookMasksDirt, BatchStopCountsRestart
VARIABLES hook, done, pending, dirty, solo, restarts, isolated, verified, wrong, bad
vars == <<hook, done, pending, dirty, solo, restarts, isolated, verified, wrong, bad>>
Ids == 1..Count
Init == /\ hook \in BOOLEAN /\ done = {} /\ pending = {} /\ dirty = 0 /\ solo = FALSE
        /\ restarts = 0 /\ isolated = {} /\ verified = {} /\ wrong = {} /\ bad = {}
Cap == IF solo \/ (hook /\ ~HookMasksDirt) THEN 1 ELSE MaxBatch
Trial(i, pollutes) ==
  /\ UNCHANGED hook
  /\ i \in Ids \ (done \cup pending)
  /\ Cardinality(pending) < Cap
  /\ pending' = pending \cup {i}
  /\ dirty' = IF dirty # 0 THEN dirty ELSE IF pollutes THEN i ELSE 0
  /\ wrong' = IF dirty # 0 THEN wrong \cup {i} ELSE wrong
  /\ done' = IF CommitBeforeControl THEN done \cup {i} ELSE done
  /\ UNCHANGED <<solo, restarts, isolated, verified, bad>>
Clear == /\ pending' = {} /\ dirty' = 0 /\ wrong' = {}
Control ==
  /\ pending # {}
  /\ UNCHANGED hook
  \* Soundness assumes residue remains visible until control. A reset hook can hide it after a later failure.
  /\ IF dirty = 0 \/ (wrong # {} /\ (ResidueHeals \/ hook))
     THEN /\ done' = done \cup pending /\ verified' = verified \cup pending /\ bad' = bad \cup wrong
          /\ UNCHANGED <<solo, restarts, isolated>>
     ELSE IF Cardinality(pending) = 1
          THEN /\ isolated' = isolated \cup pending /\ done' = done \cup pending
               /\ restarts' = restarts + 1 /\ UNCHANGED <<solo, verified, bad>>
          ELSE /\ solo' = TRUE /\ restarts' = restarts + (IF BatchStopCountsRestart THEN 1 ELSE 0)
               /\ done' = IF PartialAccept THEN done \cup (pending \ {dirty}) ELSE done
               /\ UNCHANGED <<isolated, verified, bad>>
  /\ Clear
ControlHang ==
  /\ Cardinality(pending) > 1 /\ solo' = TRUE /\ Clear
  /\ UNCHANGED <<hook, done, verified, isolated, restarts, bad>>
Hang(i) ==
  /\ UNCHANGED hook
  /\ pending # {} /\ Cardinality(pending) < Cap /\ i \in Ids \ (pending \cup done)
  /\ solo' = TRUE /\ done' = IF StuckMidBatchCommit THEN done \cup {i} ELSE done
  /\ UNCHANGED <<verified, isolated, restarts, bad>> /\ Clear
Next == ControlHang \/ Control \/ (\E i \in Ids : Hang(i) \/ (\E d \in BOOLEAN : Trial(i,d)))
        \/ (done = Ids /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
TypeOK == /\ hook \in BOOLEAN /\ bad \subseteq Ids
          /\ done \subseteq Ids /\ pending \subseteq Ids /\ verified \subseteq Ids
          /\ isolated \subseteq Ids /\ dirty \in 0..Count /\ wrong \subseteq pending
          /\ solo \in BOOLEAN /\ restarts \in Nat /\ Cardinality(pending) <= Cap
NoUnverifiedCommit == done \cap pending = {}
SoundVerdicts == done = verified \cup isolated /\ bad = {}
InnocentStaysInWorker == restarts <= MaxRestarts \/ done = Ids
AllDecided == <>(done = Ids)
=============================================================================
