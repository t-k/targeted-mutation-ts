------------------------ MODULE PlaywrightVerification ------------------------
EXTENDS Naturals, FiniteSets

(* Warm outcomes are known for planned edits first and derived edits later. A fresh run must
   prefer a surviving server edit even when the earlier batch could exhaust the budget. *)
CONSTANT WaitForExtras
Planned == {1, 2}
Derived == {3, 4}
Edits == Planned \cup Derived
VARIABLES budget, servers, available, sampled, emitted
vars == <<budget, servers, available, sampled, emitted>>
Init ==
  /\ budget \in 0..5 /\ servers \in SUBSET Edits
  /\ available = Planned /\ sampled = {} /\ emitted = {}
Extras ==
  /\ available = Planned /\ available' = Edits
  /\ UNCHANGED <<budget, servers, sampled, emitted>>
Choose(e) ==
  /\ ~WaitForExtras \/ available = Edits
  /\ Cardinality(sampled) < budget
  /\ e \in available \ sampled
  /\ ((servers \cap available) \ sampled # {}) => (e \in servers)
  /\ sampled' = sampled \cup {e}
  /\ UNCHANGED <<budget, servers, available, emitted>>
Emit(e) ==
  /\ available = Edits
  /\ (Cardinality(sampled) = budget \/ sampled = Edits)
  /\ e \in Edits \ emitted
  /\ emitted' = emitted \cup {e}
  /\ UNCHANGED <<budget, servers, available, sampled>>
Next == Extras \/ (\E e \in Edits : Choose(e) \/ Emit(e)) \/ (emitted = Edits /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Priority == (sampled \ servers # {}) => servers \subseteq sampled
Budget == Cardinality(sampled) <= budget
AllEmitted == <>(emitted = Edits)
=============================================================================
