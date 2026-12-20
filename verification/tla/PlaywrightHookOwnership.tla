------------------------ MODULE PlaywrightHookOwnership ------------------------
EXTENDS Naturals

(* A manual page persists through test A, a nested beforeAll, test B and afterAll. Any document
   may flush explicitly or at hook teardown. Hits must keep the identity of the current hook. *)
CONSTANT SyncOnHook
VARIABLES stage, owner, pending, credited, completed
vars == <<stage, owner, pending, credited, completed>>
Init ==
  /\ stage = "A" /\ owner = "A" /\ pending = {}
  /\ credited = {} /\ completed = {}

FinishA ==
  /\ stage = "A" /\ stage' = "beforeB"
  /\ owner' = IF SyncOnHook THEN "B" ELSE owner
  /\ completed' = {"A"}
  /\ UNCHANGED <<pending, credited>>

HookHit ==
  /\ stage \in {"beforeB", "afterB"}
  /\ pending' = pending \cup {<<stage, owner>>}
  /\ UNCHANGED <<stage, owner, credited, completed>>

Drain(next, id) ==
  /\ stage' = next /\ owner' = id
  /\ credited' = credited \cup {hit \in pending : hit[1] = "beforeB"}
  /\ pending' = {}
  /\ UNCHANGED completed

StartB == stage = "beforeB" /\ Drain("B", "B")
FinishB ==
  /\ stage = "B" /\ stage' = "afterB"
  /\ completed' = completed \cup {"B"}
  /\ UNCHANGED <<pending, owner, credited>>
NextFile == stage = "afterB" /\ Drain("C", "C")
Next == FinishA \/ HookHit \/ StartB \/ FinishB \/ NextFile \/ (stage = "C" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
CorrectOwner == credited \subseteq {<<"beforeB", "B">>}
NoLeak == stage = "C" => (completed = {"A", "B"} /\ pending = {})
=============================================================================
