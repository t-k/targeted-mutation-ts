---- MODULE CampaignCheckpoint ----
(* The checkpoint file of src/checkpoint.mjs, shared by several runs (processes) that may start at the same time.
   A run opens the file: when the header names its context it keeps the file and loads the outcome lines it may
   reuse, otherwise it rewrites the file with a new header. Every run then appends one line per settled candidate.
   A run that opened the file earlier keeps appending after another run has rewritten the header.

   Stamp = TRUE is the implementation: each outcome line carries the context of the run that wrote it, and a run
   loads only the lines whose context is its own. Stamp = FALSE is the behaviour before the fix (lines carry no
   context, so the header alone decides), kept in CampaignCheckpointBefore.cfg to show that NoStaleReuse fails. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Procs, Candidates, Contexts, Stamp

Outcomes == {"killed", "survived"}
Lines == [ctx : Contexts, cand : Candidates, out : Outcomes]

VARIABLES
  header,   \* context named by the file's campaign_started line ("none" before the first run)
  lines,    \* outcome lines in the file; ctx is the context of the run that really produced the line
  torn,     \* a crash left a partial trailing line
  pctx,     \* context of each run
  state,    \* "idle", "open", "done"
  loaded,   \* lines a run reused when it opened the file
  stale     \* a run reused an outcome produced under another context

vars == <<header, lines, torn, pctx, state, loaded, stale>>

Init ==
  /\ header = "none"
  /\ lines = {}
  /\ torn = FALSE
  /\ pctx \in [Procs -> Contexts]
  /\ state = [p \in Procs |-> "idle"]
  /\ loaded = [p \in Procs |-> {}]
  /\ stale = FALSE

\* What a run loads from a file whose header names its context.
Reusable(c) == {l \in lines : Stamp => l.ctx = c}

Open(p) ==
  /\ state[p] = "idle"
  /\ state' = [state EXCEPT ![p] = "open"]
  /\ torn' = FALSE                     \* a partial trailing line is truncated, or the file is rewritten
  /\ IF header = pctx[p]
       THEN /\ loaded' = [loaded EXCEPT ![p] = Reusable(pctx[p])]
            /\ stale' = (stale \/ \E l \in Reusable(pctx[p]) : l.ctx # pctx[p])
            /\ UNCHANGED <<header, lines>>
       ELSE /\ header' = pctx[p]
            /\ lines' = {}
            /\ loaded' = [loaded EXCEPT ![p] = {}]
            /\ UNCHANGED stale
  /\ UNCHANGED pctx

\* A run settles a candidate it did not reuse and appends the line, whatever the header says by now.
Record(p, c, o) ==
  /\ state[p] = "open"
  /\ ~\E l \in loaded[p] : l.cand = c
  /\ lines' = lines \cup {[ctx |-> pctx[p], cand |-> c, out |-> o]}
  /\ UNCHANGED <<header, torn, pctx, state, loaded, stale>>

CrashMidWrite(p) ==
  /\ state[p] = "open"
  /\ torn' = TRUE
  /\ state' = [state EXCEPT ![p] = "done"]
  /\ UNCHANGED <<header, lines, pctx, loaded, stale>>

Finish(p) ==
  /\ state[p] = "open"
  /\ state' = [state EXCEPT ![p] = "done"]
  /\ UNCHANGED <<header, lines, torn, pctx, loaded, stale>>

\* A later run, with any context, takes the slot of a finished one.
Restart(p, c) ==
  /\ state[p] = "done"
  /\ pctx' = [pctx EXCEPT ![p] = c]
  /\ state' = [state EXCEPT ![p] = "idle"]
  /\ loaded' = [loaded EXCEPT ![p] = {}]
  /\ UNCHANGED <<header, lines, torn, stale>>

Next ==
  \/ \E p \in Procs : Open(p) \/ Finish(p) \/ CrashMidWrite(p)
  \/ \E p \in Procs, c \in Candidates, o \in Outcomes : Record(p, c, o)
  \/ \E p \in Procs, c \in Contexts : Restart(p, c)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ header \in Contexts \cup {"none"}
  /\ lines \subseteq Lines
  /\ torn \in BOOLEAN
  /\ pctx \in [Procs -> Contexts]
  /\ state \in [Procs -> {"idle", "open", "done"}]
  /\ \A p \in Procs : loaded[p] \subseteq Lines
  /\ stale \in BOOLEAN

\* No run ever reuses an outcome produced under a context other than its own.
NoStaleReuse == ~stale
\* Everything a run holds came from its own context.
LoadedMatches == \A p \in Procs : \A l \in loaded[p] : l.ctx = pctx[p]
====
