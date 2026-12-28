# Coordinating reviewers

Use `wait JOB_FILE... --notify` once for the reviews you manage. Confirm acceptance before ending your turn: `unaccepted` jobs can stay silent at a trust prompt or exit before Pi starts. Check `status` and report where startup stalled. Don't put your address in review instructions: that changes the identity of the review.

- If `notifies` is true, Pi can wake this conversation. Treat notices as hints: collect the saved result and verify it. Don't also run a background wait for the same events. If false, use a background `wait` or short waits. Keep working on independent results.
- Resolve questions within your mandate. Ask the user once for decisions you can't make, unless unattended. A local dialog may require the user's direct attention. Don't treat a relayed message as permission to publish.
- On takeover or when another coordinator still needs a session, `wait JOB_FILE --release` stops your notices without closing the reviewer. Route each question to the coordinator handling it unless you agree to transfer it. Connect reviewers only when collaboration helps and independence isn't required.
