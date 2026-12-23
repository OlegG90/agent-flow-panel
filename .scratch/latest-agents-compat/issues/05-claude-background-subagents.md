# Claude Code: background sub-agents

Status: resolved

233 of 252 measured launches returned `status: "async_launched"`, and the node was marked completed at once. Each had its own transcript at `<session-id>/subagents/agent-<agentId>.jsonl`, so the claim in `docs/` that sub-agent steps are not recorded is outdated: the node can settle on the completion notice and the branch can be expanded.

## Answer

Fixed in https://github.com/OlegG90/agent-flow-panel/pull/11. A background launch stays `running` until its notification arrives, and sub-agents expand from their own transcripts (the first three per unit; later ones keep their report as single nodes). A foreground sub-agent expands only once it finishes, because only its result names the `agentId`.
