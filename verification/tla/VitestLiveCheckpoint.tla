---- MODULE VitestLiveCheckpoint ----
EXTENDS Naturals, FiniteSets

\* m1 has a warm answer, m2 needs verification and m3 needs isolated fallback.
Mutants == {"m1", "m2", "m3"}
CONSTANT Fault
VARIABLES observed, phase, accepted, sessionLog, checkpoint, isolatedProgressEmitted, resumed, reused
vars == <<observed, phase, accepted, sessionLog, checkpoint, isolatedProgressEmitted, resumed, reused>>

TypeOK ==
  /\ observed \in BOOLEAN /\ accepted \in BOOLEAN
  /\ phase \in {"baseline", "warm", "controlled", "published", "nextRound", "isolated", "interrupted", "crashed", "done"}
  /\ sessionLog \subseteq Mutants /\ checkpoint \subseteq Mutants
  /\ isolatedProgressEmitted \in BOOLEAN /\ resumed \in BOOLEAN /\ reused \subseteq Mutants

Init ==
  /\ observed = FALSE /\ phase = "baseline" /\ accepted = FALSE
  /\ sessionLog = {} /\ checkpoint = {} /\ isolatedProgressEmitted = FALSE
  /\ resumed = FALSE /\ reused = {}

BaselinePassed ==
  /\ phase = "baseline" /\ phase' = "warm"
  /\ UNCHANGED <<observed, accepted, sessionLog, checkpoint, isolatedProgressEmitted, resumed, reused>>

RecordObserved ==
  /\ phase = "warm" /\ ~observed /\ observed' = TRUE
  /\ UNCHANGED <<phase, accepted, sessionLog, checkpoint, isolatedProgressEmitted, resumed, reused>>

\* A control can pass before Vitest reports a file error or an unattributed exception.
SettleWarm ==
  /\ phase = "warm" /\ (observed \/ Fault = "ResultFirst")
  /\ phase' = "controlled"
  /\ sessionLog' = IF Fault = "Premature" THEN sessionLog \cup ({"m1"} \ reused) ELSE sessionLog
  /\ UNCHANGED <<observed, accepted, checkpoint, isolatedProgressEmitted, resumed, reused>>

RejectWarm ==
  /\ phase = "controlled" /\ "m1" \notin reused
  /\ phase' = "warm"
  /\ UNCHANGED <<observed, accepted, sessionLog, checkpoint, isolatedProgressEmitted, resumed, reused>>

\* The child publishes at the acceptance boundary, before the next round starts.
AcceptWarm ==
  /\ phase = "controlled" /\ phase' = "published" /\ accepted' = TRUE
  /\ sessionLog' = IF Fault = "WaitForChunk" THEN sessionLog ELSE sessionLog \cup ({"m1"} \ reused)
  /\ UNCHANGED <<observed, checkpoint, isolatedProgressEmitted, resumed, reused>>

ParentPoll ==
  /\ phase \in {"controlled", "published", "nextRound", "isolated"}
  /\ checkpoint' = checkpoint \cup sessionLog
  /\ UNCHANGED <<observed, phase, accepted, sessionLog, isolatedProgressEmitted, resumed, reused>>

StartNextRound ==
  /\ phase = "published"
  /\ ("m1" \in checkpoint \/ Fault \in {"NoAck", "WaitForChunk"})
  /\ phase' = "nextRound"
  /\ UNCHANGED <<observed, accepted, sessionLog, checkpoint, isolatedProgressEmitted, resumed, reused>>

FinishWarm ==
  /\ phase = "nextRound" /\ phase' = "isolated"
  /\ sessionLog' = sessionLog \cup ({"m1"} \ reused)
  /\ UNCHANGED <<observed, accepted, checkpoint, isolatedProgressEmitted, resumed, reused>>

ParentSyncAndEmitIsolatedProgress ==
  /\ phase = "isolated" /\ ~isolatedProgressEmitted
  /\ checkpoint' = checkpoint \cup sessionLog /\ isolatedProgressEmitted' = TRUE
  /\ UNCHANGED <<observed, phase, accepted, sessionLog, resumed, reused>>

FinishFreshTrial(m) ==
  /\ phase = "isolated" /\ m \in ({"m2", "m3"} \ reused) /\ m \notin sessionLog
  /\ sessionLog' = sessionLog \cup {m}
  /\ UNCHANGED <<observed, phase, accepted, checkpoint, isolatedProgressEmitted, resumed, reused>>

\* A graceful interruption or child death permits a final parent poll. Parent death does not.
Interrupt(flush) ==
  /\ phase \in {"controlled", "published", "nextRound", "isolated"} /\ ~resumed
  /\ checkpoint' = IF flush THEN checkpoint \cup sessionLog ELSE checkpoint
  /\ sessionLog' = {} /\ phase' = IF flush THEN "interrupted" ELSE "crashed"
  /\ UNCHANGED <<observed, accepted, isolatedProgressEmitted, resumed, reused>>

ResumeFromCheckpoint ==
  /\ phase \in {"interrupted", "crashed"} /\ ~resumed
  /\ reused' = checkpoint /\ resumed' = TRUE /\ isolatedProgressEmitted' = FALSE
  /\ phase' = "baseline" /\ observed' = FALSE
  /\ accepted' = (accepted /\ "m1" \in checkpoint)
  /\ UNCHANGED <<sessionLog, checkpoint>>

CompleteCampaign ==
  /\ phase = "isolated" /\ (Mutants \ reused) \subseteq sessionLog
  /\ checkpoint' = checkpoint \cup sessionLog /\ phase' = "done"
  /\ UNCHANGED <<observed, accepted, sessionLog, isolatedProgressEmitted, resumed, reused>>

Next ==
  \/ RecordObserved \/ BaselinePassed \/ SettleWarm \/ RejectWarm \/ AcceptWarm
  \/ ParentPoll \/ StartNextRound \/ FinishWarm \/ ParentSyncAndEmitIsolatedProgress
  \/ \E m \in {"m2", "m3"}: FinishFreshTrial(m)
  \/ Interrupt(TRUE) \/ Interrupt(FALSE) \/ ResumeFromCheckpoint \/ CompleteCampaign
  \/ (phase = "done" /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

ObservedBeforeResult == sessionLog # {} => observed
OnlyAcceptedPublished == "m1" \in (sessionLog \cup checkpoint) => accepted
NoUnacceptedReuse == "m1" \in reused => accepted
WarmPersistedBeforeIsolatedProgress == isolatedProgressEmitted => "m1" \in checkpoint
SampledNotPersistedBeforeFresh ==
  (phase \in {"baseline", "warm", "controlled", "published", "nextRound", "isolated"} /\ "m2" \notin (sessionLog \cup reused))
    => "m2" \notin checkpoint
InterruptPreservesWarm == (phase = "interrupted" /\ accepted) => "m1" \in checkpoint
DurableBeforeNextRound == phase = "nextRound" => "m1" \in checkpoint
WarmChunkDurable ==
  /\ (phase = "nextRound" => "m1" \in (sessionLog \cup reused))
  /\ sessionLog \cap reused = {}
ResumeCompleteCoversAll == phase = "done" => checkpoint = Mutants
====
