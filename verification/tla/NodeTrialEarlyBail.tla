---- MODULE NodeTrialEarlyBail ----
CONSTANTS CheckTrial, CheckEnv, ClearTimer, CheckFailedTest, CheckCompletedInventory
VARIABLES trial, failedTest, hookOnlyFail, env, completedMissing, phase, file, timer
vars == <<trial, failedTest, hookOnlyFail, env, completedMissing, phase, file, timer>>
Init == /\ file = 1 /\ timer = FALSE
        /\ trial \in BOOLEAN
        /\ failedTest = FALSE /\ hookOnlyFail = FALSE
        /\ env = FALSE /\ completedMissing = FALSE /\ phase = "running"
Arm == (trial \/ ~CheckTrial) /\ ~(env /\ CheckEnv)
Next ==
  \/ /\ phase = "running" /\ ~failedTest
     /\ failedTest' = TRUE
     /\ phase' = IF Arm THEN "grace" ELSE "running"
     /\ timer' = Arm
     /\ UNCHANGED <<trial, hookOnlyFail, env, completedMissing, file>>
  \/ /\ phase = "running" /\ ~failedTest /\ ~hookOnlyFail
     /\ hookOnlyFail' = TRUE
     /\ phase' = IF Arm /\ ~CheckFailedTest THEN "grace" ELSE "running"
     /\ timer' = (Arm /\ ~CheckFailedTest)
     /\ UNCHANGED <<trial, failedTest, env, completedMissing, file>>
  \/ /\ phase \in {"running", "grace"} /\ ~env
     /\ env' = TRUE /\ UNCHANGED <<trial, failedTest, hookOnlyFail, completedMissing, file>>
     /\ timer' = (timer /\ ~CheckEnv)
     /\ phase' = IF CheckEnv THEN "running" ELSE phase
  \/ /\ phase = "running" /\ phase' = "timeout"
     /\ UNCHANGED <<trial, failedTest, hookOnlyFail, env, completedMissing, file, timer>>
  \/ /\ phase \in {"running", "grace"} /\ file = 1
     /\ file' = 2 /\ phase' = "running"
     /\ timer' = (timer /\ ~ClearTimer)
     /\ failedTest' = FALSE /\ hookOnlyFail' = FALSE /\ env' = FALSE
     /\ completedMissing' \in BOOLEAN
     /\ UNCHANGED trial
  \/ /\ timer /\ phase \in {"running", "grace"}
     /\ phase' = IF completedMissing /\ CheckCompletedInventory THEN "unstable" ELSE "killed"
     /\ UNCHANGED <<trial, failedTest, hookOnlyFail, env, completedMissing, file, timer>>
  \/ /\ phase \in {"timeout", "killed", "unstable"} /\ UNCHANGED vars
NoStaleTimer == timer => (failedTest \/ hookOnlyFail)
NoBaselineCut == ~trial => phase \in {"running", "timeout"}
NoEnvKill == env => phase # "killed"
FailureRequired == phase = "killed" => failedTest
CompletedInventoryIntact == completedMissing => phase # "killed"
====