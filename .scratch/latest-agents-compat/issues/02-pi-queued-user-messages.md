# Pi/omp: a message queued mid-run is not shown

Status: ready-for-agent

A steering or follow-up message sent while the agent works does not fire `before_agent_start`. Its turns continue the open unit, and the text the user typed appears nowhere. `message_start` with `role: "user"` announces it, but also announces the prompt that `before_agent_start` already reported, so the two need telling apart.
