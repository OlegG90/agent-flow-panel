# OpenCode: check how `todowrite` is enabled

Status: resolved

In 2.6.7 `todowrite` is gated by the `todo` feature flag rather than `experimental.todo`. Check whether the old key still works and update `docs/installation.md`.

## Answer

The old key still works: in 2.6.7 the `todo` flag is read from `experimental.todo`, which the official docs also name. `OPENCODE_FLAGS=todo` is an addition, not a replacement. `docs/installation.md` now shows how to enable the tool. Settled by reading the 2.6.7 source, not by running it.
