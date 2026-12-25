---- MODULE NodeProgress ----
EXTENDS Naturals
CONSTANTS Flush, Retry
VARIABLES phase, done, saved, starts
vars == <<phase, done, saved, starts>>
Trials == {1, 2, 3}
Init == /\ phase = "baseline" /\ done = {} /\ saved = {} /\ starts = 1
Next ==
  \/ /\ phase = "baseline"
     /\ phase' = "running"
     /\ UNCHANGED <<done, saved, starts>>
  \/ /\ phase = "baseline"
     /\ phase' = "timeout"
     /\ starts' = IF Retry THEN starts + 1 ELSE starts
     /\ UNCHANGED <<done, saved>>
  \/ /\ phase = "running"
     /\ \E t \in Trials \ done :
          /\ done' = done \cup {t}
          /\ saved' = IF Flush THEN saved \cup {t} ELSE saved
     /\ UNCHANGED <<phase, starts>>
  \/ /\ phase = "running"
     /\ phase' = "interrupted"
     /\ UNCHANGED <<done, saved, starts>>
  \/ /\ phase = "interrupted"
     /\ phase' = "running"
     /\ done' = saved
     /\ UNCHANGED <<saved, starts>>
  \/ /\ phase = "timeout"
     /\ UNCHANGED vars
Durable == phase = "interrupted" => done = saved
SingleAttempt == starts = 1
====
