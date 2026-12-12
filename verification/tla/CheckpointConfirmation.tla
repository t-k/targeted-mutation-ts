-------------------- MODULE CheckpointConfirmation --------------------
EXTENDS Naturals
VARIABLES confirmed, cached, complete, attempts
vars == <<confirmed, cached, complete, attempts>>
Init == /\ confirmed = FALSE /\ cached = FALSE
        /\ complete = FALSE /\ attempts = 0
Trial == /\ ~cached
         /\ confirmed' \in BOOLEAN
         /\ cached' = confirmed'
         /\ complete' = confirmed'
         /\ attempts' = IF attempts < 2 THEN attempts + 1 ELSE 2
Resume == /\ cached /\ complete' = TRUE
          /\ UNCHANGED <<confirmed, cached, attempts>>
ChangeFixture == /\ confirmed' = FALSE /\ cached' = FALSE
                 /\ complete' = FALSE /\ attempts' = 0
Spec == Init /\ [][Trial \/ Resume \/ ChangeFixture]_vars
Sound == (cached \/ complete) => confirmed
Retry == (~confirmed /\ attempts > 0) => ENABLED Trial
=======================================================================
