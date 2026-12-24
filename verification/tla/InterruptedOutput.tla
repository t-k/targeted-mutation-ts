-------------------------- MODULE InterruptedOutput --------------------------
(* The end of an `analyze` run (ts/bin/tmt.mts) and the signals that can arrive during it. The run is analyzed, the
   modules for the output are loaded, and the output is written. Loading waits, so a signal can arrive there. Deciding
   and writing in one step does not wait, so no signal can come between them. A second signal ends the process at once.
   Writing can also fail for one of the outputs, which makes the exit code 1 unless a signal came first.

   All constants are TRUE in the implementation. KeepFirst = FALSE lets the second signal set the exit code, and
   DecideLast = FALSE decides the reported exit code before the modules are loaded. BaselineLast = FALSE updates the
   baseline before they are loaded, and ReportLast = FALSE writes the JSON report before the output that fails. These are
   the behaviour before the fixes, kept to show that the properties fail there. *)
EXTENDS Naturals, Sequences

CONSTANTS KeepFirst, DecideLast, BaselineLast, ReportLast

Signals == {"SIGINT", "SIGTERM"}
None == "none"
Error == "error"

VARIABLES phase,    \* "analyzing", "loading", "exited"
          arrived,  \* the signals in the order in which they arrived
          decided,  \* the signal that the report is going to name
          report,   \* the signal in the written report, or "unwritten"
          exit,     \* the signal or the error that the exit code stands for, or "none" for the result of the run
          baseline  \* "old", or "new" once the run has updated it

vars == <<phase, arrived, decided, report, exit, baseline>>

First == IF arrived = <<>> THEN None ELSE Head(arrived)

Init == phase = "analyzing" /\ arrived = <<>> /\ decided = None /\ report = "unwritten" /\ exit = None
        /\ baseline = "old"

\* A run that a signal has interrupted leaves the baseline alone.
UpdatedBaseline == IF First = None THEN "new" ELSE baseline

\* The first signal is noted, and the run goes on to write a partial report.
FirstSignal(signal) == phase # "exited" /\ arrived = <<>>
                       /\ arrived' = <<signal>>
                       /\ UNCHANGED <<phase, decided, report, exit, baseline>>

\* The second one ends the process without a report.
SecondSignal(signal) == phase # "exited" /\ Len(arrived) = 1
                        /\ arrived' = Append(arrived, signal)
                        /\ phase' = "exited"
                        /\ exit' = (IF KeepFirst THEN First ELSE signal)
                        /\ UNCHANGED <<decided, report, baseline>>

StartLoading == phase = "analyzing"
                /\ phase' = "loading"
                /\ decided' = (IF DecideLast THEN decided ELSE First)
                /\ baseline' = (IF BaselineLast THEN baseline ELSE UpdatedBaseline)
                /\ UNCHANGED <<arrived, report, exit>>

Write == phase = "loading"
         /\ phase' = "exited"
         /\ decided' = (IF DecideLast THEN First ELSE decided)
         /\ report' = decided'
         /\ exit' = First
         /\ baseline' = (IF BaselineLast THEN UpdatedBaseline ELSE baseline)
         /\ UNCHANGED arrived

\* Another output than the JSON report cannot be written. The baseline may have been updated by then or not.
WriteFails == phase = "loading"
              /\ phase' = "exited"
              /\ decided' = (IF DecideLast THEN First ELSE decided)
              /\ report' = (IF ReportLast THEN report ELSE decided')
              /\ exit' = (IF First = None THEN Error ELSE First)
              /\ baseline' \in (IF BaselineLast THEN {baseline, UpdatedBaseline} ELSE {baseline})
              /\ UNCHANGED arrived

Next == \/ \E signal \in Signals : FirstSignal(signal) \/ SecondSignal(signal)
        \/ StartLoading \/ Write \/ WriteFails \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"analyzing", "loading", "exited"}
          /\ Len(arrived) <= 2 /\ \A i \in DOMAIN arrived : arrived[i] \in Signals
          /\ decided \in Signals \cup {None}
          /\ report \in Signals \cup {None, "unwritten"}
          /\ exit \in Signals \cup {None, Error}
          /\ baseline \in {"old", "new"}

FirstSignalWins == phase = "exited" /\ arrived # <<>> => exit = First
ReportMatchesExit == report # "unwritten" => report = exit
SignalKeepsBaseline == phase = "exited" /\ exit \in Signals => baseline = "old"
=============================================================================
