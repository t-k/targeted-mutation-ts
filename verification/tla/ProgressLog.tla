---- MODULE ProgressLog ----
EXTENDS Naturals, Sequences
CONSTANTS KeepTail, SkipBad
VARIABLES written, polled, offset, pending, emitted, failed

\* Two valid lines, a malformed line (9), another valid line and an unfinished one.
\* A poll can see any prefix. Once a parse fails, even a final poll cannot skip it.
Stream == <<1, 2, 3, 0, 4, 0, 9, 0, 5, 0, 6>>
Init == /\ written = 0 /\ polled = 0 /\ offset = 0
        /\ pending = <<>> /\ emitted = <<>> /\ failed = FALSE
WriteByte == /\ written < Len(Stream)
             /\ written' = written + 1
             /\ UNCHANGED <<polled, offset, pending, emitted, failed>>
Poll == LET bytes == pending \o SubSeq(Stream, offset + Len(pending) + 1, written)
            ends == {i \in DOMAIN bytes : bytes[i] = 0} \cup {0}
            bad == {i \in ends : i > 1 /\ bytes[i-1] = 9}
            good == {i \in ends : \A j \in bad : i < j}
            cut == CHOOSE i \in good : \A j \in good : j <= i
        IN IF failed /\ ~SkipBad THEN UNCHANGED <<written, polled, offset, pending, emitted, failed>>
           ELSE /\ polled' = written
                /\ failed' = (bad # {})
                /\ offset' = IF SkipBad /\ failed' THEN offset + cut + 2 ELSE IF KeepTail THEN offset + cut ELSE written
                /\ emitted' = emitted \o SubSeq(bytes, 1, cut)
                /\ pending' = IF KeepTail /\ ~failed' THEN SubSeq(bytes, cut + 1, Len(bytes)) ELSE <<>>
                /\ UNCHANGED written
Next == WriteByte \/ Poll
OutputPrefix ==
  emitted = SubSeq(Stream, 1, IF polled >= 6 THEN 6 ELSE IF polled >= 4 THEN 4 ELSE 0)
Reconstruction == /\ polled <= written
                  /\ failed = (polled >= 8)
                  /\ offset = Len(emitted)
                  /\ emitted = SubSeq(Stream, 1, offset)
                  /\ (emitted = <<>> \/ emitted[Len(emitted)] = 0)
                  /\ IF failed THEN offset = 6 /\ pending = <<>>
                     ELSE /\ offset + Len(pending) = polled
                          /\ pending = SubSeq(Stream, offset + 1, polled)
                          /\ \A i \in DOMAIN pending : pending[i] # 0
====
