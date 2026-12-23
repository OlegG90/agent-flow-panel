# Pi/omp: a message queued mid-run is not shown

Status: resolved

A steering or follow-up message sent while the agent works does not fire `before_agent_start`. Its turns continue the open unit, and the text the user typed appears nowhere. `message_start` with `role: "user"` announces it, but also announces the prompt that `before_agent_start` already reported, so the two need telling apart.

## Answer

`message_start` is now the only source of requests, so the two events need no telling apart: every human prompt fires it, queued or not. Checked in a real Pi 1.4.0 session with a scripted model: a steering and a follow-up message each open their own unit. omp was checked against its 19.8.10 source and replayed events only.
