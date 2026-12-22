# Claude Code: false and missing requests

Status: ready-for-agent

Measured on the 60 newest transcripts of one machine: 581 of 2156 units were not human requests (task notifications, peer messages, `isMeta` records), and 40 of 1442 human prompts were dropped because their `content` is an array (e.g. with images). Newer records carry `origin.kind`; older ones do not, so a fallback is needed.
