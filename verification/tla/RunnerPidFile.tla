---------------------------- MODULE RunnerPidFile ----------------------------
(* The supervisor (src/runner-process.mjs) records the process group of the runner it starts in a `.pid` file.
   When an interruption makes the CLI clean up, it signals the group named by every `.pid` file it finds
   (stopCopyProcesses in src/vitest.mjs). A group that has ended frees its number, and the system may hand the
   number to an unrelated process.

   Retire = TRUE is the implementation: the supervisor renames the file in the step in which it learns that the
   group has ended. Retire = FALSE is the behaviour before the fix, kept to show that the property fails there. *)
CONSTANT Retire

VARIABLES group,       \* "none", "alive", "ended"
          file,        \* "none", "live" (a `.pid` file the cleanup reads), "retired" (`.pid.done`)
          supervisor,  \* "running", "finishing" (the group ended, not yet handled), "done"
          reused,      \* the number now belongs to an unrelated process
          wrongKill    \* the cleanup signalled the unrelated process

vars == <<group, file, supervisor, reused, wrongKill>>

Init == group = "none" /\ file = "none" /\ supervisor = "running" /\ reused = FALSE /\ wrongKill = FALSE

Spawn == group = "none" /\ supervisor = "running"
         /\ group' = "alive" /\ file' = "live"
         /\ UNCHANGED <<supervisor, reused, wrongKill>>

\* The runner exits, or the supervisor's deadline ends it.
GroupEnds == group = "alive"
             /\ group' = "ended" /\ supervisor' = "finishing"
             /\ UNCHANGED <<file, reused, wrongKill>>

\* The supervisor handles the end of the group and exits.
Finish == supervisor = "finishing"
          /\ supervisor' = "done"
          /\ file' = (IF Retire THEN "retired" ELSE file)
          /\ UNCHANGED <<group, reused, wrongKill>>

\* The system reuses the number once the supervisor has reaped the group.
Reuse == group = "ended" /\ supervisor = "done" /\ ~reused
         /\ reused' = TRUE
         /\ UNCHANGED <<group, file, supervisor, wrongKill>>

\* The CLI cleans up at any moment: it signals what each live `.pid` file names.
Cleanup == file = "live"
           /\ wrongKill' = (wrongKill \/ reused)
           /\ group' = (IF group = "alive" THEN "ended" ELSE group)
           /\ supervisor' = (IF group = "alive" THEN "finishing" ELSE supervisor)
           /\ UNCHANGED <<file, reused>>

Next == Spawn \/ GroupEnds \/ Finish \/ Reuse \/ Cleanup \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK == /\ group \in {"none", "alive", "ended"}
          /\ file \in {"none", "live", "retired"}
          /\ supervisor \in {"running", "finishing", "done"}
          /\ reused \in BOOLEAN /\ wrongKill \in BOOLEAN

\* No live file is left behind by a supervisor that has finished, so the cleanup never signals a reused number.
NoStaleTarget == supervisor = "done" => file # "live"
NoWrongKill == ~wrongKill
=============================================================================
