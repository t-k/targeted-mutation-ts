------------------------ MODULE ResetLifetime ------------------------
EXTENDS Naturals

CONSTANT Forward
VARIABLES phase, cancelled, started, finished, failed, forwarded, control
vars == <<phase, cancelled, started, finished, failed, forwarded, control>>

Init == /\ phase = "ready" /\ cancelled = FALSE /\ started = 0
        /\ finished = 0 /\ failed = 0 /\ forwarded = 0 /\ control = FALSE

Start == /\ phase = "ready" /\ ~cancelled
         /\ phase' = "hook" /\ started' = started + 1
         /\ UNCHANGED <<cancelled, finished, failed, forwarded, control>>

Abort == /\ ~cancelled /\ cancelled' = TRUE
         /\ IF phase = "hook" /\ Forward
            THEN /\ phase' = "stop" /\ forwarded' = forwarded + 1
            ELSE /\ phase' = IF phase \in {"ready", "reset"} THEN "done" ELSE phase
                 /\ UNCHANGED forwarded
         /\ UNCHANGED <<started, finished, failed, control>>

Timeout == /\ phase = "hook" /\ phase' = "stop"
           /\ UNCHANGED <<cancelled, started, finished, failed, forwarded, control>>

Settle(ok) == /\ phase \in {"hook", "stop"} /\ (ok => phase = "hook")
              /\ finished' = finished + 1
              /\ failed' = IF ok THEN failed ELSE failed + 1
              /\ phase' = IF ok /\ ~cancelled THEN "reset" ELSE "done"
              /\ UNCHANGED <<cancelled, started, forwarded, control>>

Control == /\ phase = "reset" /\ ~cancelled /\ control' = TRUE /\ phase' = "done"
           /\ UNCHANGED <<cancelled, started, finished, failed, forwarded>>

Advance == Start \/ Timeout \/ Settle(FALSE) \/ Settle(TRUE) \/ Control
Next == Abort \/ Advance \/ (phase = "done" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Advance)

StopOnAbort == cancelled => phase \in {"stop", "done"}
CountOnce == /\ started <= 1 /\ finished <= started /\ failed <= finished /\ forwarded <= started
             /\ (phase = "done" => finished = started)
             /\ (control => finished = 1 /\ failed = 0)
Terminates == <>(phase = "done")
======================================================================
