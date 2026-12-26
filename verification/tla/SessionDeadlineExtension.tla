---------------------------- MODULE SessionDeadlineExtension ----------------------------
(* A Playwright or Vitest session runs under two timers: the supervisor (src/runner-process.mjs) and the parent
   that spawned it (supervisePlaywrightSession / superviseSession), five seconds later. Both are armed with an
   estimate made before the session starts. The session grants itself more time for work the estimate leaves out
   by writing a cumulative total to a file (src/session-deadline.mjs). When a timer fires it reads the file and
   waits on for any part of the total it has not applied yet; otherwise it stops the session.

   Extend = TRUE is the implementation. Extend = FALSE is the behaviour before the fix: the timers ignore the
   grants, and NoPrematureExpiry fails. *)
EXTENDS Naturals

CONSTANTS Base, Margin, MaxGrant, Extend, Fault

ASSUME Base \in Nat \ {0} /\ Margin \in Nat \ {0} /\ MaxGrant \in Nat /\ Extend \in BOOLEAN

MaxTime == Base + Margin + MaxGrant

VARIABLES planGrants, waiting, \* one unit of the cumulative grant is reserved for planning
          now,          \* elapsed time
          granted,      \* the cumulative grant in the file
          session,      \* "working", "hung" (grants nothing more), "done" (exited or stopped)
          supDeadline, supApplied, supState,  \* supState: "running", "finished", "expired"
          parDeadline, parApplied, parState,  \* parState: "waiting", "closed", "killed"
          expiredAt

vars == <<planGrants, waiting, now, granted, session, supDeadline, supApplied, supState, parDeadline, parApplied, parState, expiredAt>>

TypeOK == /\ now \in 0..MaxTime
          /\ granted \in 0..MaxGrant
          /\ session \in {"working", "hung", "done"}
          /\ supState \in {"running", "finished", "expired"}
          /\ parState \in {"waiting", "closed", "killed"}
          /\ supApplied \in 0..MaxGrant /\ parApplied \in 0..MaxGrant

Init == /\ planGrants = 0 /\ waiting = FALSE
        /\ now = 0 /\ granted = 0 /\ session = "working"
        /\ supDeadline = Base /\ supApplied = 0 /\ supState = "running"
        /\ parDeadline = Base + Margin /\ parApplied = 0 /\ parState = "waiting"
        /\ expiredAt = 0

\* The session measures extra work, or plans extra trials, and adds them to the file.
Grant == /\ UNCHANGED <<planGrants, waiting>>
         /\ session = "working" /\ supState = "running"
         /\ \E g \in 1..2 : granted + g <= MaxGrant /\ granted' = granted + g
         /\ UNCHANGED <<now, session, supDeadline, supApplied, supState, parDeadline, parApplied, parState, expiredAt>>

Hang == /\ UNCHANGED <<planGrants, waiting>>
        /\ session = "working"
        /\ session' = "hung"
        /\ UNCHANGED <<now, granted, supDeadline, supApplied, supState, parDeadline, parApplied, parState, expiredAt>>

Exit == /\ UNCHANGED <<planGrants, waiting>>
        /\ session = "working"
        /\ session' = "done"
        /\ UNCHANGED <<now, granted, supDeadline, supApplied, supState, parDeadline, parApplied, parState, expiredAt>>

SupSeesExit == /\ UNCHANGED <<planGrants, waiting>>
               /\ session = "done" /\ supState = "running"
               /\ supState' = "finished"
               /\ UNCHANGED <<now, granted, session, supDeadline, supApplied, parDeadline, parApplied, parState, expiredAt>>

ParSeesClose == /\ UNCHANGED <<planGrants, waiting>>
                /\ supState \in {"finished", "expired"} /\ parState = "waiting"
                /\ parState' = "closed"
                /\ UNCHANGED <<now, granted, session, supDeadline, supApplied, supState, parDeadline, parApplied, expiredAt>>

\* Time passes only up to the next armed deadline: a timer fires when it is due.
Tick == /\ UNCHANGED <<planGrants, waiting>>
        /\ now < MaxTime
        /\ (supState = "running" => now < supDeadline)
        /\ (parState = "waiting" => now < parDeadline)
        /\ now' = now + 1
        /\ UNCHANGED <<granted, session, supDeadline, supApplied, supState, parDeadline, parApplied, parState, expiredAt>>

SupFire == /\ UNCHANGED <<planGrants, waiting>>
           /\ supState = "running" /\ now = supDeadline
           /\ IF Extend /\ granted > supApplied
                THEN /\ supDeadline' = now + (granted - supApplied) /\ supApplied' = granted
                     /\ UNCHANGED <<session, supState, expiredAt>>
                ELSE /\ supState' = "expired" /\ session' = "done" /\ expiredAt' = now
                     /\ UNCHANGED <<supDeadline, supApplied>>
           /\ UNCHANGED <<now, granted, parDeadline, parApplied, parState>>

ParFire == /\ UNCHANGED <<planGrants, waiting>>
           /\ parState = "waiting" /\ now = parDeadline
           /\ IF Extend /\ granted > parApplied
                THEN /\ parDeadline' = now + (granted - parApplied) /\ parApplied' = granted
                     /\ UNCHANGED parState
                ELSE /\ parState' = "killed" /\ UNCHANGED <<parDeadline, parApplied>>
           /\ UNCHANGED <<now, granted, session, supDeadline, supApplied, supState, expiredAt>>

\* Both timers have settled; nothing is left to happen.
Terminated == supState # "running" /\ parState # "waiting" /\ UNCHANGED vars

GrantPlan ==
  /\ session = "working" /\ supState = "running" /\ granted < MaxGrant
  /\ (planGrants = 0 \/ (Fault = "DoubleGrant" /\ planGrants = 1))
  /\ planGrants' = planGrants + 1 /\ granted' = granted + 1
  /\ UNCHANGED <<waiting, now, session, supDeadline, supApplied, supState, parDeadline, parApplied, parState, expiredAt>>

BeginWait ==
  /\ session = "working" /\ ~waiting
  /\ (planGrants > 0 \/ Fault = "LateGrant")
  /\ waiting' = TRUE
  /\ UNCHANGED <<planGrants, now, granted, session, supDeadline, supApplied, supState, parDeadline, parApplied, parState, expiredAt>>

BudgetBeforeWait == waiting => planGrants > 0
PlanGrantedOnce == planGrants <= 1

Next == GrantPlan \/ BeginWait \/ Grant \/ Hang \/ Exit \/ SupSeesExit \/ ParSeesClose \/ Tick \/ SupFire \/ ParFire \/ Terminated

Spec == Init /\ [][Next]_vars
        /\ WF_vars(Tick) /\ WF_vars(SupFire) /\ WF_vars(ParFire) /\ WF_vars(SupSeesExit) /\ WF_vars(ParSeesClose)

\* The supervisor stops a session exactly at the estimate plus everything granted, never earlier.
NoPrematureExpiry == supState = "expired" => expiredAt = Base + granted

\* While the supervisor runs, the elapsed time never exceeds the estimate plus the grants.
Bounded == supState = "running" => now <= Base + granted

\* The parent never stops the supervisor while it is still waiting on a live session.
ParentAfterSupervisor == parState = "killed" => supState \in {"finished", "expired"}

\* A session that hangs is stopped.
HungStops == (session = "hung") ~> (supState = "expired")
\* The parent's wait always ends.
ParentEnds == <>(parState # "waiting")
=============================================================================
