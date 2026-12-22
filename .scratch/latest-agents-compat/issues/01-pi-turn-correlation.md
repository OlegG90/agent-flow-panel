# Pi/omp: turns collapse into the first one

Status: resolved

`message_update` and `tool_call` carry no `turnIndex` (Pi 1.4.0-1.11.0, omp 19.8.10), but the extension read it and fell back to turn `0`. All text and tools landed in the first turn; later turns rendered as empty `Harness` nodes. `shims.d.ts` shadowed Pi's real types, so the compiler could not object, and the test fixture supplied the missing field.

## Acceptance

- [x] Text and tools stay in the turn that produced them
- [x] A run resumed after `agent_end` continues the same unit instead of opening `(unknown request)`
- [x] Runs without a human request (Pi custom message, omp revive) do not open a unit when there is one to continue
- [x] A late `agent_end` from a replaced omp loop does not cut off the running turn
- [x] The parent id is read from `<timestamp>_<id>.jsonl` with either path separator
- [x] The adapter typechecks against Pi's own types
