-------------------------- MODULE CopyReuse --------------------------
EXTENDS Naturals
CONSTANT Guard, FreeOnStop, Exclusive
VARIABLES state, dirty, allocated, leases
vars == <<state, dirty, allocated, leases>>
Init == state = "empty" /\ dirty = FALSE /\ allocated = FALSE /\ leases = 0
Create == state = "empty" /\ state' = "ready" /\ dirty' = FALSE
          /\ allocated' = TRUE /\ UNCHANGED leases
Start == (state = "ready" \/ (~Exclusive /\ state = "running"))
         /\ state' = "running" /\ leases' = leases + 1
         /\ UNCHANGED <<dirty, allocated>>
Finish == state = "running" /\ state' = "checking" /\ dirty' \in BOOLEAN
          /\ leases' = leases - 1 /\ UNCHANGED allocated
Release == state = "checking"
           /\ state' = (IF dirty /\ Guard THEN "empty" ELSE "ready")
           /\ allocated' = (state' = "ready")
           /\ UNCHANGED <<dirty, leases>>
Stop == state' = "closed" /\ dirty' = FALSE /\ leases' = 0
        /\ allocated' = (allocated /\ ~FreeOnStop)
Next == Create \/ Start \/ Finish \/ Release \/ Stop
CleanLease == state \in {"ready", "running", "closed"} => ~dirty
NoLeak == /\ allocated \in BOOLEAN
          /\ (state \in {"empty", "closed"} => ~allocated)
SingleLease == leases \in 0..1
======================================================================
