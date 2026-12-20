---------------------------- MODULE WorkerObservationFlush ----------------------------
(* The node:test preload in the processes and threads of one test file (review 2026-12-06 A2, A10).

   Part 1, the marker: the runner sets TMT_NODE_TEST_FILE; node:test starts the test file with NODE_TEST_CONTEXT.
   The preload of the test file removes the marker before any test code runs, so a child process or a Worker that
   a test starts inherits NODE_TEST_CONTEXT but never the marker, and only the test file registers node:test hooks.
   A Worker never registers hooks (it is not a main thread).

   Part 2, a Worker's observations: the Worker covers code (Hit), answers the test (Post), and the test may
   terminate() it at any time, which skips the `exit` event. With FlushOnPost the snapshot is written before every
   message, as a `.part` file renamed over the previous snapshot; an interrupted write leaves the old snapshot.

   Part 3, the cost bound: writing before every message costs a full serialization each time, so a Worker that
   sends messages faster than its snapshot can be written (Throttle) lets some of them leave without one. With
   MarkOnSkip a small `.pending` marker is written before such a message leaves, and the next full snapshot removes
   it; a Worker terminated in between leaves the marker, and the runner then treats its coverage as incomplete.

   Part 4, shared memory: a Worker can expose results without a message. With MarkOnHit, its first new hit
   after each successful snapshot creates a marker. The hit, write and rename run synchronously. Termination
   can interrupt the write, and a failed publish leaves the marker in place for a later attempt. *)
EXTENDS Naturals, FiniteSets

CONSTANTS FlushOnPost, ConsumeMarker, Throttle, MarkOnSkip, MarkOnHit, Sites

VARIABLES
  phase,        \* "boot" | "running" (the test file's preload has run)
  fileEnv,      \* whether the test file's process.env still has the marker
  started,      \* carriers started by tests: [kind, marker inherited]
  hooks,        \* kinds of process that registered node:test hooks
  mem,          \* sites the Worker has covered (in memory)
  part,         \* contents of the `.part` last written
  writing,      \* a `.part` is written and not renamed yet
  persisted,    \* sites in the renamed snapshot file (what the runner reads)
  seen,         \* sites whose effect the test has observed through a message
  worker,       \* "alive" | "terminated" | "exited"
  pending       \* the `.pending` marker exists

vars == <<phase, fileEnv, started, hooks, mem, part, writing, persisted, seen, worker, pending>>
snapshotVars == <<mem, part, writing, persisted, seen, worker, pending>>

Kinds == {"child", "worker"}

Init ==
  /\ phase = "boot"
  /\ fileEnv = TRUE
  /\ started = {}
  /\ hooks = {}
  /\ mem = {}
  /\ part = {}
  /\ writing = FALSE
  /\ persisted = {}
  /\ seen = {}
  /\ worker = "alive"
  /\ pending = FALSE

\* Preload of the test file: NODE_TEST_CONTEXT and the marker are both present; register hooks, consume the marker.
BootTestFile ==
  /\ phase = "boot"
  /\ phase' = "running"
  /\ hooks' = hooks \cup {"testfile"}
  /\ fileEnv' = IF ConsumeMarker THEN FALSE ELSE fileEnv
  /\ UNCHANGED <<started>> /\ UNCHANGED snapshotVars

\* A test starts a child process or a Worker; it inherits the environment (and NODE_TEST_CONTEXT).
Start(k) ==
  /\ phase = "running"
  /\ started' = started \cup {[kind |-> k, marker |-> fileEnv]}
  /\ UNCHANGED <<phase, fileEnv, hooks>> /\ UNCHANGED snapshotVars

\* Preload of a started carrier: hooks only with the marker, and only in a main thread.
BootCarrier(c) ==
  /\ c.marker /\ c.kind = "child"
  /\ hooks' = hooks \cup {c.kind}
  /\ UNCHANGED <<phase, fileEnv, started>> /\ UNCHANGED snapshotVars

Hit(s) ==
  /\ worker = "alive" /\ ~writing
  /\ mem' = mem \cup {s}
  /\ pending' = (pending \/ MarkOnHit)
  /\ UNCHANGED <<phase, fileEnv, started, hooks, part, writing, persisted, seen, worker>>

\* postMessage: with FlushOnPost the snapshot is written first (two steps: write `.part`, rename).
BeginFlush ==
  /\ worker = "alive" /\ ~writing /\ FlushOnPost
  /\ part' = mem
  /\ writing' = TRUE
  /\ UNCHANGED <<phase, fileEnv, started, hooks, mem, persisted, seen, worker, pending>>

Rename ==
  /\ worker = "alive" /\ writing
  /\ persisted' = part
  /\ writing' = FALSE
  /\ pending' = FALSE
  /\ UNCHANGED <<phase, fileEnv, started, hooks, mem, part, seen, worker>>

FailedWrite ==
  /\ worker = "alive" /\ writing
  /\ writing' = FALSE
  /\ UNCHANGED <<phase, fileEnv, started, hooks, mem, part, persisted, seen, worker, pending>>

\* The message carries the effect of everything covered so far.
Post ==
  /\ worker = "alive" /\ ~writing
  /\ FlushOnPost => persisted = mem
  /\ seen' = seen \cup mem
  /\ UNCHANGED <<phase, fileEnv, started, hooks, mem, part, writing, persisted, worker, pending>>

\* A message sent too soon after the last snapshot leaves without one; with MarkOnSkip the marker is written first.
PostSkipped ==
  /\ worker = "alive" /\ ~writing /\ Throttle
  /\ seen' = seen \cup mem
  /\ pending' = IF MarkOnSkip THEN TRUE ELSE pending
  /\ UNCHANGED <<phase, fileEnv, started, hooks, mem, part, writing, persisted, worker>>

\* terminate(): no `exit` event, nothing more is written; a pending `.part` is never renamed.
Terminate ==
  /\ worker = "alive"
  /\ worker' = "terminated"
  /\ UNCHANGED <<phase, fileEnv, started, hooks, mem, part, writing, persisted, seen, pending>>

NaturalExit ==
  /\ worker = "alive" /\ ~writing
  /\ worker' = "exited"
  /\ persisted' = mem
  /\ pending' = FALSE
  /\ UNCHANGED <<phase, fileEnv, started, hooks, mem, part, writing, seen>>

Next ==
  \/ BootTestFile
  \/ \E k \in Kinds : Start(k)
  \/ \E c \in started : BootCarrier(c)
  \/ \E s \in Sites : Hit(s)
  \/ BeginFlush \/ Rename \/ FailedWrite \/ Post \/ PostSkipped \/ Terminate \/ NaturalExit

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in {"boot", "running"}
  /\ hooks \subseteq {"testfile", "child", "worker"}
  /\ mem \subseteq Sites /\ part \subseteq Sites /\ persisted \subseteq Sites /\ seen \subseteq Sites
  /\ writing \in BOOLEAN
  /\ worker \in {"alive", "terminated", "exited"}
  /\ pending \in BOOLEAN

\* Only the test file boots a node:test harness.
HooksOnlyInTestFile == hooks \subseteq {"testfile"}

\* Everything the test could have seen from the Worker is in the snapshot the runner reads, however it ended,
\* or the marker tells the runner that the snapshot may be short.
SeenIsPersisted == worker # "alive" => (seen \subseteq persisted \/ pending)

\* A test may have observed the result through shared memory even before the first message.
AllHitsAccountedFor == worker # "alive" => (mem = persisted \/ pending)

\* The file the runner reads is always a complete snapshot of a past state, never a torn write.
PersistedIsSnapshot == persisted \subseteq mem
=======================================================================================
