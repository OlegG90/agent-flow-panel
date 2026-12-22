# omp: sub-agents probably do not expand

Status: needs-info

omp re-binds extensions to each `task` child's own runtime (`task/executor.ts`), so a child likely reports to a separate tracker and the parent's launch node stays empty. This is read from source, not observed: confirm with a live run first. `before_subagent_spawn` carries `parentToolCallId`; batched calls put their items in `tasks[]`.

Do not subscribe to `session_branch` for this: it reports the user's own branches, and registering those as children would graft them under an unrelated sub-agent launch.
