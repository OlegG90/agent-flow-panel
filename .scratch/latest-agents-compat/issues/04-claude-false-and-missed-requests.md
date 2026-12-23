# Claude Code: false and missing requests

Status: resolved

Measured on the 60 newest transcripts of one machine: 581 of 2156 units were not human requests (task notifications, peer messages, `isMeta` records), and 40 of 1442 human prompts were dropped because their `content` is an array (e.g. with images). Newer records carry `origin.kind`; older ones do not, so a fallback is needed.

## Answer

Fixed in https://github.com/OlegG90/agent-flow-panel/pull/11. Requests are recognised by `origin.kind`, with a text check for older records. Prompts stored as blocks and messages queued mid-run are included; everything else continues the open unit. On the 60 newest transcripts no `origin.kind: "human"` prompt is missed.
