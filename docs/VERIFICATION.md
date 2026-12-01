# Verification evidence — dsh-tool-router v0.1.0

This file records only verifiable facts from the development of `dsh-tool-router`. Test commands were re-run at packaging time; the remaining items are observations already captured in trace logs, review records and recorded test output. No number here is estimated or invented.

## Automated checks (re-run at packaging time)

- `node --check plugin.mjs` and `node --check index.mjs` — both pass, exit code 0.
- `node --test` — 69 pass / 0 fail. Recorded progression: 65/65 before the repair round, observation-point tests added afterwards to reach 69/69.

## Independent review

- Two rounds of fresh-context review by clean-context reviewers.
- Round 1: NEEDS_REVISION with three defects → repaired → Round 2: PASS.

## Decision API (d3-turbo) live tests

- 4 candidates → correctly hit `code-review` at probability 0.9998.
- 656 candidates → correct no-fit outcome (`none`).
- 3 chunks submitted in parallel → each chunk returned HTTP 200; probabilities merged into one global winner.

## Production trace hits (real model decisions)

- `socratic-tutor` (skill) — 0.873.
- `openviking` (tool) — 0.607.
- `mcp__xiaohongshu__*` (tool) — 0.9997 and 0.9845.

## Candidate pool (measured)

- 609 invocable skills + 47 registered tools = 656 candidates.
- 222 of 831 `SKILL.md` entries were filtered out (not model-invocable).

## Read-only safety property

- The update-check CLI (`check`) only reports; it never upgrades any tool.
- `sync` is read-only by default; only `sync --apply` writes, and it writes only `data/tools.json` (registry snapshot), never `~/.dsh/TOOL-REGISTRY.md`.
