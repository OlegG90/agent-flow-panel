# Claude Code: background sub-agents

Status: ready-for-agent

233 of 252 measured launches returned `status: "async_launched"`, and the node was marked completed at once. Each had its own transcript at `<session-id>/subagents/agent-<agentId>.jsonl`, so the claim in `docs/` that sub-agent steps are not recorded is outdated: the node can settle on the completion notice and the branch can be expanded.
