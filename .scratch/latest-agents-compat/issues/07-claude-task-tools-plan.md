# Claude Code: Plan panel stays empty

Status: needs-triage

The to-do tools are off by default on newer models since 2.1.233 (`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` restores them). Where they exist, `TaskCreate`/`TaskUpdate` send one change at a time, unlike the full `TodoWrite` list the adapter reads.
