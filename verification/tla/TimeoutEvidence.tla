---- MODULE TimeoutEvidence ----
CONSTANT Freeze
VARIABLES seen, expected, timedOut
Init == /\ seen = {}
        /\ expected = {}
        /\ timedOut = FALSE
Next == \E event \in {"failure", "runtime", "summary", "timeout"} :
    LET update(s) == CASE event = "summary" -> {}
                       [] event = "timeout" -> s
                       [] OTHER -> s \cup {event}
    IN /\ timedOut' = (timedOut \/ event = "timeout")
       /\ seen' = IF Freeze /\ timedOut THEN seen ELSE update(seen)
       /\ expected' = IF timedOut THEN expected ELSE update(expected)
FrozenEvidence == seen = expected
====
