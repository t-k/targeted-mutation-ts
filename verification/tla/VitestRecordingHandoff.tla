---- MODULE VitestRecordingHandoff ----
EXTENDS Naturals

CONSTANT Fault
VARIABLE s

Init ==
  \E serial \in BOOLEAN : s = [phase |-> "warm", recording |-> "pending", progress |-> FALSE,
       reply |-> "pending", warmLive |-> TRUE, otherLive |-> FALSE,
       serial |-> serial, retries |-> 0, plainPassed |-> FALSE, killed |-> FALSE,
       interrupted |-> FALSE, aborted |-> FALSE, removed |-> FALSE, lateWrite |-> FALSE, lateStart |-> FALSE]

\* A silent session can publish its recording without a progress event.
Publish ==
  /\ s.phase = "warm" /\ ~s.aborted
  /\ \E r \in {"complete", "empty", "missing", "incomplete"}, p \in BOOLEAN :
       s' = [s EXCEPT !.phase = "waiting", !.recording = r, !.progress = p]

Accept ==
  \/ s.recording \in {"complete", "empty"}
  \/ (s.recording = "missing" /\ Fault = "MissingIsEmpty")
  \/ (s.recording = "incomplete" /\ Fault = "IncompleteAccepted")

\* The parent may finish preparation after cancellation and cleanup.
Respond ==
  /\ s.phase = "waiting" /\ (s.progress \/ Fault # "ProgressOnlyReader")
  /\ (~s.removed \/ Fault = "LateWrite")
  /\ s' = [s EXCEPT !.reply = IF Accept THEN "ready" ELSE "failed",
                    !.lateWrite = s.removed,
                    !.phase = IF Accept THEN "extras" ELSE "retry"]

RunExtras ==
  /\ s.phase = "extras" /\ ~s.aborted
  /\ s' = [s EXCEPT !.phase = IF s.recording = "empty" THEN "finished" ELSE "baseline"]

WarmExit ==
  /\ s.warmLive /\ (s.aborted \/ s.phase \in {"retry", "baseline", "finished"})
  /\ s' = [s EXCEPT !.warmLive = FALSE]

\* A failed handoff restarts the legacy path without a recorder.
StartSuite ==
  /\ s.phase \in {"retry", "baseline", "rewrite"}
  /\ (~s.aborted \/ Fault = "StartAfterAbort") /\ ~s.removed
  /\ (~s.serial \/ ~s.warmLive \/ Fault = "SerialOverlap")
  /\ s.phase # "retry" \/ s.retries = 0 \/ (Fault = "UnboundedRetry" /\ s.retries < 2)
  /\ s' = [s EXCEPT !.otherLive = TRUE, !.lateStart = s.aborted,
                    !.retries = IF s.phase = "retry" THEN @ + 1 ELSE @,
                    !.phase = CASE s.phase = "retry" -> "legacy"
                                [] s.phase = "baseline" -> "plain"
                                [] OTHER -> "mutant"]

SessionExitDuringRecording ==
  /\ s.phase = "legacy" /\ s.warmLive /\ s.otherLive /\ ~s.aborted
  /\ s' = [s EXCEPT !.warmLive = FALSE, !.otherLive = FALSE,
                    !.interrupted = Fault = "FalseInterrupt",
                    !.phase = IF Fault = "FalseInterrupt" THEN "finished" ELSE "restart"]

RestartRecording ==
  /\ s.phase = "restart" /\ ~s.aborted
  /\ s' = [s EXCEPT !.otherLive = TRUE, !.phase = "legacy"]

FinishSuite ==
  /\ s.otherLive
  /\ \E passed \in BOOLEAN :
       s' = [s EXCEPT !.otherLive = FALSE,
                       !.plainPassed = @ \/ (s.phase = "plain" /\ passed),
                       !.killed = s.phase = "mutant" /\ ~passed /\ ~s.aborted,
                       !.phase = CASE s.phase = "plain" /\ passed -> "rewrite"
                                   [] s.phase = "legacy" /\ passed ->
                                      IF Fault = "LegacyReference" THEN "rewrite" ELSE "baseline"
                                   [] s.phase = "legacy" /\ ~passed /\ s.retries < 2
                                      /\ Fault = "UnboundedRetry" -> "retry"
                                   [] OTHER -> "finished"]

SkipPlain ==
  /\ Fault = "WarmReference" /\ s.phase = "baseline"
  /\ s' = [s EXCEPT !.phase = "rewrite"]

Abort ==
  /\ ~s.aborted /\ ~s.removed
  /\ s' = [s EXCEPT !.aborted = TRUE, !.interrupted = TRUE]

Cleanup ==
  /\ (s.aborted \/ s.phase = "finished") /\ ~s.warmLive /\ ~s.otherLive /\ ~s.removed
  /\ s' = [s EXCEPT !.removed = TRUE]

Work == SessionExitDuringRecording \/ RestartRecording \/ Publish \/ Respond \/ RunExtras \/ WarmExit \/ StartSuite \/ FinishSuite
        \/ SkipPlain \/ Cleanup \/ (s.removed /\ UNCHANGED s)

Spec == Init /\ [][Work \/ Abort]_s /\ WF_s(Work)
Ends == <>s.removed
ExtrasNeedCompleteRecording == s.reply = "ready" => s.recording \in {"complete", "empty"}
OneSuiteAtATime == s.serial => ~(s.warmLive /\ s.otherLive)
NoWriteAfterTempRemoved == ~s.lateWrite
KillNeedsPlainBaseline == s.killed => s.plainPassed
NoStartAfterAbort == ~s.lateStart
InterruptNeedsAbort == s.interrupted => s.aborted
AtMostOneRetry == s.retries <= 1
====
