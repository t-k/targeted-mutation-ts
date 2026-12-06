---------------------------- MODULE HookSupervisor ----------------------------
(* The after-failed-trial hook on POSIX (src/hook-process.mjs).
   tmt and the supervisor share a process group; the hook runs in a group of its
   own. Signals sent to tmt's group reach tmt and the supervisor, never the hook,
   so the supervisor must stop the hook whenever it stops supervising.

   HandlersFirst: the supervisor installs its signal handlers before it starts
   the hook (FALSE models starting the hook first, which leaves a window where a
   group signal ends the supervisor and orphans the hook).
   AllowGroupKill: a SIGKILL may hit the whole group (no handler can run). *)
EXTENDS TLC

CONSTANTS HandlersFirst, AllowGroupKill

VARIABLES tmt, sup, hook, handlers

vars == <<tmt, sup, hook, handlers>>

Init ==
  /\ tmt = "waiting"            \* blocked in spawnSync
  /\ sup = "starting"
  /\ hook = "none"
  /\ handlers = FALSE

\* Startup of the supervisor: handlers and the hook in the configured order.
InstallHandlers ==
  /\ sup = "starting" /\ ~handlers
  /\ (HandlersFirst \/ hook = "running")
  /\ handlers' = TRUE
  /\ sup' = IF hook = "running" THEN "running" ELSE "starting"
  /\ UNCHANGED <<tmt, hook>>

StartHook ==
  /\ sup = "starting" /\ hook = "none"
  /\ (~HandlersFirst \/ handlers)
  /\ hook' = "running"
  /\ sup' = IF handlers THEN "running" ELSE "starting"
  /\ UNCHANGED <<tmt, handlers>>

HookFinishes ==
  /\ hook = "running" /\ sup = "running"
  /\ hook' = "done" /\ sup' = "done"
  /\ UNCHANGED <<tmt, handlers>>

\* The time limit, a handled group signal, or the parent watch noticing that tmt
\* is gone: the supervisor kills the hook's group and reports.
SupervisorStops ==
  /\ sup = "running" /\ hook = "running"
  /\ hook' = "killed" /\ sup' = "done"
  /\ UNCHANGED <<tmt, handlers>>

\* SIGINT/SIGTERM/SIGHUP to tmt's group. tmt either handles it (the CLI) or dies.
GroupSignal ==
  /\ tmt \in {"waiting"}
  /\ \E handled \in BOOLEAN : tmt' = IF handled THEN "waiting" ELSE "dead"
  /\ IF sup \in {"starting", "running"}
       THEN IF handlers
              THEN /\ sup' = "done"
                   /\ hook' = IF hook = "running" THEN "killed" ELSE "none_started"
              ELSE /\ sup' = "dead" /\ UNCHANGED hook
       ELSE UNCHANGED <<sup, hook>>
  /\ UNCHANGED handlers

TmtKilledAlone ==
  /\ tmt = "waiting"
  /\ tmt' = "dead"
  /\ UNCHANGED <<sup, hook, handlers>>

GroupKill ==
  /\ AllowGroupKill
  /\ tmt # "dead"
  /\ tmt' = "dead"
  /\ sup' = IF sup \in {"starting", "running"} THEN "dead" ELSE sup
  /\ UNCHANGED <<hook, handlers>>

\* tmt's spawnSync returns once the supervisor has ended.
TmtResumes ==
  /\ tmt = "waiting" /\ sup \in {"done", "dead"}
  /\ hook # "running"           \* the hook's pipes are closed
  /\ tmt' = "resumed"
  /\ UNCHANGED <<sup, hook, handlers>>

Next ==
  \/ InstallHandlers \/ StartHook \/ HookFinishes \/ SupervisorStops
  \/ GroupSignal \/ TmtKilledAlone \/ GroupKill \/ TmtResumes

Spec == Init /\ [][Next]_vars /\ WF_vars(InstallHandlers) /\ WF_vars(StartHook)
        /\ WF_vars(SupervisorStops) /\ WF_vars(TmtResumes)

TypeOK ==
  /\ tmt \in {"waiting", "dead", "resumed"}
  /\ sup \in {"starting", "running", "done", "dead"}
  /\ hook \in {"none", "none_started", "running", "done", "killed"}

\* A running hook always has a live supervisor that will stop it.
NoOrphanHook == hook = "running" => sup \in {"starting", "running"}

\* A tmt that handles the signal gets control back.
TmtGetsControlBack == (tmt = "waiting") ~> (tmt # "waiting")
=============================================================================
