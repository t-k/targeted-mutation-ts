---------------------------- MODULE WeakenedPairs ----------------------------
EXTENDS FiniteSets

(* Two projects share both test modules. The current project may have deleted foo since the
   selected revision. The old baseline, reused replay and isolated confirmation use old tests.
   A fallback may happen before or after the baseline, but must not broaden a selector. *)
CONSTANT Exact
All == {"a","b"} \X {"foo","bar"}
Selected == {<<"a","foo">>, <<"b","bar">>}
VARIABLES phase, deleted, oldKills, currentKills, ran, weak
vars == <<phase, deleted, oldKills, currentKills, ran, weak>>
inputs == <<deleted, oldKills, currentKills>>
Present == {pair \in All : ~deleted \/ pair[2] # "foo"}
Use == IF Exact THEN Selected ELSE All

Init ==
  /\ phase = "old"
  /\ deleted \in BOOLEAN
  /\ oldKills \in SUBSET All /\ currentKills \in SUBSET All
  /\ ran = {} /\ weak = FALSE

Start ==
  /\ phase = "old" /\ phase' \in {"warm", "fresh"}
  /\ ran' = ran \cup Use
  /\ UNCHANGED <<inputs, weak>>
Replay ==
  /\ phase = "warm" /\ phase' \in {"confirm", "fresh"}
  /\ ran' = ran \cup Use
  /\ UNCHANGED <<inputs, weak>>
Confirm ==
  /\ phase \in {"confirm", "fresh"}
  /\ phase' = IF oldKills \cap Use # {} THEN "control" ELSE "done"
  /\ ran' = ran \cup Use
  /\ UNCHANGED <<inputs, weak>>
Control ==
  /\ phase = "control" /\ phase' = "done"
  /\ ran' = ran \cup (Use \cap Present)
  /\ weak' = (currentKills \cap Use \cap Present = {})
  /\ UNCHANGED inputs
Next == Start \/ Replay \/ Confirm \/ Control \/ (phase = "done" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
OnlySelected == ran \subseteq Selected
Accurate == phase = "done" => (weak = (oldKills \cap Selected # {} /\ currentKills \cap Selected \cap Present = {}))
=============================================================================
