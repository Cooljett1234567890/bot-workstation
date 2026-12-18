---
name: council
description: Run the bot-workstation council — named bots as review seats, score out of 10, worker revises up to the target. Trigger when the user says "council".
---

# Council (bot-workstation)

This skill lives at `core/skills/council/` and is copied into each bot's isolated Pi
config when the bot enables `council`.

## How it runs
- `POST /api/council` with `{ worker, seats, instruction, target, maxRounds, jester, haleySeat }`
  starts a council run; `GET /api/council/state` shows rounds, scores and the log.
- Seats are existing bot ids, so every seat keeps its own soul, memory, MCPs and tools.
  A seat sees only the work product shown to it — never the target score, prior scores,
  the round number, or that it is inside a retry loop.
- Each round: the worker produces or revises the work; all seats review in parallel and
  end with `Score X/10`; the worker revises until every scored seat meets the target or
  `maxRounds` is reached.
- The jester runs a normal-looking read-only review prompt on the free GLM-5.3-Flash
  lane and is never scored; its output is logged, never shown as a seat score.
- Optional Haley/Muse seat is off by default until the web tile is linked.
- Never silently substitute a paid model; if a seat fails or is unavailable, report it
  in the log/score table as no-score rather than guessing.

## Rules
- Seats are read-only: they review the work, they do not edit files.
- Do not leak the target score or round number to seats.
- Keep the worker's memory/soul its own; the council does not share bot files.
