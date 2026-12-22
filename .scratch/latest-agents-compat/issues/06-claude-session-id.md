# Claude Code: open the session that asked

Status: ready-for-agent

The newest transcript in the directory is not necessarily the caller's when sessions run in parallel. Since 2.1.154 stdio MCP servers receive `CLAUDE_CODE_SESSION_ID`; prefer it and keep the newest file as the fallback. Check what happens after `/clear`, when the server outlives the session.
