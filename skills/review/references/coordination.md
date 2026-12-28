# Coordinating reviewers

Use `wait JOB_FILE... --notify` once for the reviews you manage, including ones already running. Don't add a parent address to reviewer instructions: that changes the identity of the review. The CLI handles launches and notifications. Never send text into a terminal.

- If `notifies` is true, Pi can wake this conversation. Treat notices as hints: collect the saved result and verify it. Don't also run a background wait for the same events. If false, use a background `wait` or short waits. Don't block the user or wait for the slowest job.
- Resolve questions within your mandate. Ask the user once for decisions you can't make, unless unattended. A local dialog may require the user's direct attention. Don't treat a relayed message as permission to publish.
- On takeover or when another coordinator still needs a session, `wait JOB_FILE --release` stops your notices without closing the reviewer. On handback, check what's changed and subscribe again if needed. Avoid competing edits. Route each question to the coordinator handling it unless you agree to transfer it. Connect reviewers only when collaboration helps and independence isn't required.
