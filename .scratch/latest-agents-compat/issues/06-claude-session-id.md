# Claude Code: open the session that asked

Status: resolved

The newest transcript in the directory is not necessarily the caller's when sessions run in parallel. Since 2.1.154 stdio MCP servers receive `CLAUDE_CODE_SESSION_ID`; prefer it and keep the newest file as the fallback. Check what happens after `/clear`, when the server outlives the session.

## Answer

Fixed in https://github.com/OlegG90/agent-flow-panel/pull/11. `/clear` changes the session but not the server's environment, so the variable goes stale (observed on 2.1.354). The caller is therefore looked up by `_meta["claudecode/toolUseId"]` first, then `CLAUDE_CODE_SESSION_ID`; the newest file is used only when neither is known.

Not verified live: that Claude Code sends this key with the call. Without it the panel stays on the old session after `/clear`.
