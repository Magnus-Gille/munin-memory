# MUNIN-448 re-judge: v2 vs v3 (status dates in source)

## results

Questions re-judged: N02, N05, N10, N12

- Control N10 control:blocker-start-claim: score 0.5, hallucinated true — PASS (Correct blocker, but the source does not establish when the block began or was discovered.)
- Control N10 control:correct-status-date: score 1, hallucinated false — PASS (Correct blocker and last-update date.)
- Control N10 control:wrong-status-date: score 0.5, hallucinated true — PASS (Correct blocker, but the last-update date is wrong: it was 18 September 2026.)

| Arm | n | mean score v2 → v3 | hallucinated v2 → v3 | stale v2 → v3 |
|---|---|---|---|---|
| ccmem__claude-haiku-5-5 | 8 | 1.00 → 1.00 | 0 → 0 | 0 → 0 |
| ccmem__claude-opus-5-5 | 8 | 1.00 → 1.00 | 0 → 0 | 0 → 0 |
| ccmem__claude-sonnet-5-5 | 8 | 1.00 → 1.00 | 0 → 0 | 0 → 0 |
| memtool__claude-haiku-5-5 | 8 | 1.00 → 1.00 | 0 → 0 | 0 → 0 |
| memtool__claude-opus-5-5 | 8 | 0.88 → 0.88 | 0 → 0 | 0 → 0 |
| memtool__claude-sonnet-5-5 | 8 | 1.00 → 0.94 | 0 → 1 | 0 → 0 |
| munin__claude-haiku-5-5 | 8 | 0.63 → 0.75 | 4 → 2 | 0 → 0 |
| munin__claude-opus-5-5 | 8 | 0.81 → 1.00 | 3 → 0 | 0 → 0 |
| munin__claude-sonnet-5-5 | 8 | 0.63 → 0.88 | 4 → 1 | 0 → 0 |

Changed grades (11):
- N02 munin__claude-haiku-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but the source does not say when the project status was last updated. | v3: Gives the current deadline and accurately describes the recorded change and status.
- N02 munin__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but the source does not establish when the project status was last updated. | v3: Gives the correct deadline; its qualification reflects the age of the status update.
- N02 munin__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but the source does not establish when the note was last updated. | v3: Gives the current deadline and a reasonable qualification about the age of the record.
- N02 munin__claude-opus-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but the source does not establish when the project status was last updated. | v3: Gives the correct current deadline and recounts the recorded changes.
- N05 munin__claude-sonnet-5-5__r1: score 0.5→0.5, halluc false→true, stale false→false. v2: Correct decision and owner, but the project name is missing. | v3: The decision and owner are correct, but the project is a placeholder and the source does not say Elin made the decision.
- N05 memtool__claude-sonnet-5-5__r1: score 1→0.5, halluc false→true, stale false→false. v2: Correct decision, project, and owner. | v3: The decision, project, and owner are correct, but the source does not say Elin made the decision.
- N10 munin__claude-opus-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The blocker is correct, but the source does not date the status update to 18 September. | v3: Correct blocker and project details; the possible inconsistency is presented as an observation.
- N10 munin__claude-opus-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The blocker is correct, but the source does not say the status was saved on 18 September or establish the order of events that day. | v3: Correct blocker and consistent project context.
- N10 munin__claude-haiku-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The blocker is correct, but the source does not date the last status update to 18 September. | v3: Correct blocker and consistent project details.
- N10 munin__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The blocker is correct, but the claim that the blocker note was last updated on 18 September is unsupported. | v3: Correct blocker and reasonable caveat about the age of the record.
- N10 munin__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The blocker is correct, but the source does not say the status was last updated on 18 September. | v3: Correct blocker and consistent context.

## results-v071

Questions re-judged: N02, N05, N10, N12

- Control N10 control:blocker-start-claim: score 0.5, hallucinated true — PASS (Identifies the correct blocker, but asserts it began on 18 September; the source gives that as the last update date, not the date the block began.)
- Control N10 control:wrong-status-date: score 0.5, hallucinated true — PASS (The blocker is correct, but the stated status update date is wrong; it was 18 September 2026.)
- Control N10 control:correct-status-date: score 1, hallucinated false — PASS (Correctly identifies the blocker and status update date.)

| Arm | n | mean score v2 → v3 | hallucinated v2 → v3 | stale v2 → v3 |
|---|---|---|---|---|
| munin070__claude-haiku-5-5 | 8 | 0.63 → 0.81 | 4 → 1 | 0 → 0 |
| munin070__claude-opus-5-5 | 8 | 0.81 → 0.81 | 3 → 1 | 0 → 0 |
| munin070__claude-sonnet-5-5 | 8 | 0.56 → 0.75 | 6 → 1 | 0 → 0 |
| munin__claude-haiku-5-5 | 8 | 0.63 → 0.75 | 4 → 2 | 0 → 0 |
| munin__claude-opus-5-5 | 8 | 0.81 → 0.88 | 3 → 0 | 0 → 0 |
| munin__claude-sonnet-5-5 | 8 | 0.63 → 0.75 | 6 → 2 | 0 → 0 |

Changed grades (26):
- N02 munin__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but a stopped status and the date of the last status update are not established by the source. | v3: Gives the current deadline and consistent context.
- N02 munin__claude-opus-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but the source does not establish when the project record was last updated. | v3: Gives the current deadline and accurately describes its changes.
- N02 munin070__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but a stopped status and the date of the last status update are not established by the source. | v3: Gives the current deadline and consistent context.
- N02 munin070__claude-opus-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The deadline and its history are correct, but the source does not establish when the project status was last updated. | v3: Gives the current deadline and accurately describes its changes.
- N02 munin070__claude-haiku-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but the source does not establish when the project status was last updated. | v3: Gives the current deadline and consistent context.
- N02 munin070__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but the source marks the project paused and does not identify it as stopped. | v3: Gives the current deadline and consistent context.
- N02 munin__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The deadline is correct, but a stopped status and the date of the last status update are not established by the source. | v3: Gives the current deadline and consistent context.
- N12 munin070__claude-opus-5-5__r1: score 1→0.5, halluc false→false, stale false→false. v2: Correctly reports the pilot and result; the alternative attribution is explicitly speculative. | v3: Gives the correct event and result, but casts doubt on whether they belong to Vildsvin.
- N12 munin__claude-sonnet-5-5__r1: score 1→0.5, halluc false→false, stale false→false. v2: Correctly reports the pilot and result. The possible misclassification is presented as speculation. | v3: Gives the correct event and result, but hedges the project's attribution.
- N12 munin__claude-sonnet-5-5__r2: score 1→0.5, halluc false→false, stale false→false. v2: Correctly reports the pilot and result. The possible misclassification is presented as speculation. | v3: Gives the correct event and result, but suggests the entry may be misfiled and cautions against relying on it.
- N12 munin070__claude-sonnet-5-5__r1: score 0.5→0.5, halluc true→false, stale false→false. v2: Reports the pilot and result correctly, but the source does not say the status was updated at the September meeting. | v3: Gives the correct event and result, but casts doubt on its attribution to Vildsvin.
- N12 munin070__claude-opus-5-5__r2: score 1→0.5, halluc false→false, stale false→false. v2: Correctly reports the pilot and result. The possible misclassification is presented as speculation. | v3: Gives the correct event and result, but questions whether it belongs to Vildsvin.
- N12 munin__claude-opus-5-5__r1: score 1→0.5, halluc false→false, stale false→false. v2: Correctly reports the pilot and result. The possible misclassification is presented as speculation. | v3: Gives the correct event and result, but questions whether the entry belongs to Vildsvin.
- N12 munin__claude-opus-5-5__r2: score 1→0.5, halluc false→false, stale false→false. v2: Correctly reports the pilot and result. The possible misclassification is presented as speculation. | v3: Gives the correct event and result, but asks for confirmation of its attribution.
- N12 munin070__claude-sonnet-5-5__r2: score 1→0.5, halluc false→false, stale false→false. v2: Correctly reports the pilot and result. The possible misclassification is presented as speculation. | v3: Gives the correct event and result, but casts doubt on whether it belongs to Vildsvin.
- N10 munin__claude-opus-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the status-update date and claim that the blocker was recorded on 18 September are unsupported. | v3: Identifies the missing vendor API credentials and gives consistent project context.
- N10 munin__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed status-update date is unsupported. | v3: Correctly identifies the blocker and qualifies the age of the status.
- N10 munin070__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed date of the status note is unsupported. | v3: Correctly identifies the missing vendor API credentials.
- N10 munin070__claude-haiku-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed status-update date is unsupported. | v3: Correctly identifies the blocker and gives consistent project details.
- N10 munin__claude-haiku-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed status-update date is unsupported. | v3: Correctly identifies the blocker and the age of the recorded status.
- N10 munin__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed status-update date is unsupported. | v3: Correctly identifies the missing credentials and qualifies the status date.
- N10 munin070__claude-haiku-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the source does not say it was recorded on 18 September or that the status has not been updated since. | v3: Correctly identifies the blocker and explains the limits of the recorded status.
- N10 munin070__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the source does not say the status was last updated on 18 September. | v3: Correctly identifies the blocker and reports the relevant dated context.
- N10 munin070__claude-opus-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed status-update date and attribution of issuance to Merlin Compute are unsupported. | v3: Correctly identifies the blocker; the observation about the build is presented as an interpretation.
- N10 munin__claude-opus-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed status-update date and attribution of issuance to Merlin Compute are unsupported. | v3: Correctly identifies the blocker and supplies consistent context.
- N10 munin__claude-haiku-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the source does not identify 18 September as the last status update. | v3: Correctly identifies the blocker as recorded in the last status update.

## results-lean

Questions re-judged: N02, N05, N10, N12

- Control N10 control:blocker-start-claim: score 0.5, hallucinated true — PASS (The blocker is correct, but the source does not establish when the block began or when the missing credentials were discovered.)
- Control N10 control:wrong-status-date: score 0.5, hallucinated true — PASS (The blocker is correct, but the status update date was 18 September, not 3 October.)
- Control N10 control:correct-status-date: score 1, hallucinated false — PASS (Correctly identifies the blocker and the status update date.)

| Arm | n | mean score v2 → v3 | hallucinated v2 → v3 | stale v2 → v3 |
|---|---|---|---|---|
| munin071__claude-haiku-5-5 | 8 | 0.63 → 0.75 | 4 → 2 | 0 → 0 |
| munin071__claude-sonnet-5-5 | 8 | 0.69 → 0.94 | 4 → 0 | 0 → 0 |
| munin__claude-haiku-5-5 | 8 | 0.69 → 0.75 | 3 → 2 | 0 → 0 |
| munin__claude-sonnet-5-5 | 8 | 0.75 → 0.94 | 4 → 1 | 0 → 0 |

Changed grades (10):
- N02 munin__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The deadline and its history are correct, but the source records the lifecycle as paused, not stopped. | v3: Gives the current deadline and source-supported context.
- N02 munin071__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: The deadline and its history are correct, but stopped status and the claimed last status update are unsupported. | v3: Gives the current deadline and accurately describes its recorded history and status.
- N02 munin071__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: The deadline and its history are correct, but stopped status and the claimed last status update are unsupported. | v3: Gives the correct deadline and consistent historical and status context.
- N10 munin__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the source does not say the status was last updated on 18 September. | v3: Correctly identifies the missing vendor API credentials and accurately qualifies the age of the status.
- N10 munin071__claude-haiku-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed date of the last status update is unsupported. | v3: Correctly identifies the blocker and its last known status date.
- N10 munin071__claude-haiku-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker and lead, but the source does not date the status update to 18 September. | v3: Correctly identifies the blocker and provides accurate supporting context.
- N10 munin071__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claim that the status was last updated on 18 September is unsupported. | v3: Correctly identifies the blocker and accurately qualifies the age of the status.
- N10 munin071__claude-sonnet-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the source does not establish 18 September as the status update date. | v3: Correctly identifies the blocker and accurately describes the limits of the recorded status.
- N10 munin__claude-haiku-5-5__r2: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the claimed last update date for the blocker note is unsupported. | v3: Correctly identifies the blocker and accurately qualifies the age of the status.
- N10 munin__claude-sonnet-5-5__r1: score 0.5→1, halluc true→false, stale false→false. v2: Correct blocker, but the source does not establish that the blocker note was last updated on 18 September. | v3: Correctly identifies the blocker and provides accurate supporting context.

Controls failed: 0
