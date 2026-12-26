---- MODULE JsonCompact ----
EXTENDS Naturals, Sequences
CONSTANT Guard
VARIABLES original, report, expanded

RECURSIVE Catalog(_)
Catalog(tests) ==
  IF tests = <<>> THEN <<>>
  ELSE LET prefix == Catalog(SubSeq(tests, 1, Len(tests) - 1))
           last == tests[Len(tests)]
       IN IF last \in {prefix[i] : i \in DOMAIN prefix}
          THEN prefix ELSE Append(prefix, last)

Inline(tests) == [catalog |-> <<>>, ids |-> <<>>, tests |-> tests]
Compact(r) ==
  IF r.catalog # <<>> \/ "invalid" \in {r.tests[i] : i \in DOMAIN r.tests}
  THEN r
  ELSE LET cat == Catalog(r.tests)
           index(t) == CHOOSE j \in DOMAIN cat : cat[j] = t
       IN [catalog |-> cat, ids |-> [i \in DOMAIN r.tests |-> index(r.tests[i]) - 1], tests |-> <<>>]

Expand(r) ==
  IF Guard /\ r.catalog = <<>> THEN r
  ELSE Inline([i \in DOMAIN r.ids |-> r.catalog[r.ids[i] + 1]])

Init ==
  /\ original \in UNION {{Inline(t) : t \in [1..n -> {"alpha", "beta", "invalid"}]} : n \in 0..3}
  /\ report = Compact(original)
  /\ expanded = FALSE
Next ==
  /\ UNCHANGED original
  /\ report' = Expand(report)
  /\ expanded' = TRUE
RoundTrip == expanded => report = original
Idempotent == IF expanded THEN Expand(report) = report ELSE Compact(report) = report
====
