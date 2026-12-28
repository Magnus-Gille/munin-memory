# Resumption test of the log tail (MUNIN-481)

Run on 28 December 2026. It decided whether Munin should show newer logs next to a project
status when that status is read (MUNIN-466, step 1).

## Method

- Fifteen questions about resuming a code project, one per project, written from the
  statuses alone before the newer logs were read.
- Three arms with the same model and instructions: **A** Munin as deployed, **B** the same
  Munin with the log tail turned on, **C** only the git clones and the ticket tracker.
  A and B read a copy of the production database.
- A second model checked the answer key against the sources without seeing any answers, and
  its corrections were used as they stood. A third scored the 45 shuffled answers without
  knowing which arm they came from.

## Result

| Arm | Correct of 15 |
|---|---|
| A, Munin as deployed | 12 |
| B, with the log tail | 12 |
| C, repository and tracker only | 14 |

A and B missed the same three questions. In each, the newer fact was in the repository or
the tracker but not in the project's own logs, so the log tail could not have shown it. For
two of them, logs under other projects mentioned the subject. In arm A the agents searched
the logs on their own. C missed one question, about a comment in
an outside repository that only Munin had recorded.

## Decision

The rule fixed in advance was that if C did at least as well as B, a code project's status
becomes a pure pointer and the log tail is not built. The tail was therefore removed.

## Limits

- One run per arm, so a difference of two questions is within what chance can produce. That
  B gave no gain over A matters more for the decision than C's lead.
- Every project was chosen because its status was behind its logs, which favours B.
- The questions told the agents what to look for. An agent that does not suspect that a
  status is old may not search the logs, and this test does not measure that.
- Two of the three misses depend on how strictly the key is read. Scored leniently, A and B
  reach at most 14, level with C, and the rule gives the same decision.
