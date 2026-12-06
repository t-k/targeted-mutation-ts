---- MODULE WorkerSlots ----
\* Worker slots for temporary copies, and the order of the focused analysis and the session.
\* Every copy alive at the same time holds a distinct slot (TMT_WORKER_INDEX); a copy takes the lowest free
\* slot and gives it back when it is disposed. With --concurrency 1 the focused recording run finishes before
\* the session starts, and the focused trials start after the session ends, so no two suite runs overlap.
EXTENDS Naturals, FiniteSets

CONSTANTS Copies, Serial

VARIABLES slot, focused, session

vars == <<slot, focused, session>>

None == 99
Used == {slot[c] : c \in {d \in Copies : slot[d] # None}}
Alive == {c \in Copies : slot[c] # None}
LowestFree == CHOOSE n \in 0..Cardinality(Copies) : n \notin Used /\ \A m \in 0..(n - 1) : m \in Used

FocusedPhases == {"idle", "recording", "recorded", "trials", "done"}
SessionPhases == {"idle", "running", "done"}

TypeOK ==
  /\ slot \in [Copies -> (0..Cardinality(Copies)) \cup {None}]
  /\ focused \in FocusedPhases
  /\ session \in SessionPhases

Init ==
  /\ slot = [c \in Copies |-> None]
  /\ focused = "idle"
  /\ session = "idle"

Acquire(c) ==
  /\ slot[c] = None
  /\ slot' = [slot EXCEPT ![c] = LowestFree]
  /\ UNCHANGED <<focused, session>>

Release(c) ==
  /\ slot[c] # None
  /\ slot' = [slot EXCEPT ![c] = None]
  /\ UNCHANGED <<focused, session>>

StartRecording ==
  /\ focused = "idle"
  /\ focused' = "recording"
  /\ UNCHANGED <<slot, session>>

FinishRecording ==
  /\ focused = "recording"
  /\ focused' = "recorded"
  /\ UNCHANGED <<slot, session>>

\* Beside the session (concurrency above one) the session starts at once; serially it waits for the recording.
StartSession ==
  /\ session = "idle"
  /\ (Serial => focused = "recorded")
  /\ session' = "running"
  /\ UNCHANGED <<slot, focused>>

FinishSession ==
  /\ session = "running"
  /\ session' = "done"
  /\ UNCHANGED <<slot, focused>>

\* The focused trials always run after the session has ended (besideSession awaits it).
StartTrials ==
  /\ focused = "recorded"
  /\ session = "done"
  /\ focused' = "trials"
  /\ UNCHANGED <<slot, session>>

FinishTrials ==
  /\ focused = "trials"
  /\ focused' = "done"
  /\ UNCHANGED <<slot, session>>

Next ==
  \/ \E c \in Copies : Acquire(c) \/ Release(c)
  \/ StartRecording \/ FinishRecording \/ StartSession \/ FinishSession \/ StartTrials \/ FinishTrials

Spec == Init /\ [][Next]_vars

DistinctSlots == \A a, b \in Alive : a # b => slot[a] # slot[b]
SlotBounded == \A c \in Alive : slot[c] < Cardinality(Copies)
FocusedRunning == focused \in {"recording", "trials"}
SerialNoOverlap == Serial => ~(FocusedRunning /\ session = "running")
====
