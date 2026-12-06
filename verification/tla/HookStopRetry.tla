--------------------------- MODULE HookStopRetry ---------------------------
(* Stopping the after-failed-trial hook (src/hook-process.mjs, stopHookGroup).
   A SIGKILL sent to the hook's process group can reach nobody: macOS answers
   EPERM while the only member it finds is not signalable, and a process can
   join the group a moment after the kill. A single attempt then leaves the
   hook running until it ends by itself, and tmt waits for it.

   Retry: the supervisor repeats the kill until it has seen the hook exit
   (FALSE models the single attempt of 0.11.7).
   MaxRefusals: how many attempts in a row may reach nobody. *)
EXTENDS Naturals

CONSTANTS Retry, MaxRefusals

VARIABLES sup, hook, refusals

vars == <<sup, hook, refusals>>

Init == sup = "running" /\ hook = "running" /\ refusals = 0

\* The signal, the time limit or the parent watch: the first attempt.
Interrupt ==
  /\ sup = "running"
  /\ \/ /\ hook' = "killed" /\ sup' = "reported" /\ UNCHANGED refusals
     \/ /\ refusals < MaxRefusals
        /\ refusals' = refusals + 1
        /\ sup' = IF Retry THEN "stopping" ELSE "reported"
        /\ UNCHANGED hook

\* The interval that repeats the kill while the hook has not been seen to exit.
RetryKill ==
  /\ sup = "stopping" /\ hook = "running"
  /\ \/ /\ hook' = "killed" /\ sup' = "reported" /\ UNCHANGED refusals
     \/ /\ refusals < MaxRefusals
        /\ refusals' = refusals + 1
        /\ UNCHANGED <<sup, hook>>

Next == Interrupt \/ RetryKill

Spec == Init /\ [][Next]_vars /\ WF_vars(Interrupt) /\ WF_vars(RetryKill)

TypeOK ==
  /\ sup \in {"running", "stopping", "reported"}
  /\ hook \in {"running", "killed"}
  /\ refusals \in 0..MaxRefusals

\* Once the supervisor has reported, the hook is not left running.
ReportedMeansStopped == sup = "reported" => hook = "killed"

\* tmt gets control back: the hook does not outlive the stop.
HookStops == <>(hook = "killed")
=============================================================================
