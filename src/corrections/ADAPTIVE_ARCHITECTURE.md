# Adaptive Taste Learning

Svelka keeps `src/corrections/` as the authoritative evidence and preference-state layer. Adaptive learning does not maintain a second preference database.

Sources flow through bounded adapters: completed live turns, project git history/diffs, historical sessions, and imported sessions. The adaptive model returns validated structured candidates. Candidates become unverified evidence and enter the same correction compiler/reducer used by explicit preferences. Inference cannot self-verify or directly promote itself.

Explicit user corrections remain the strongest evidence and can immediately promote or supersede inferred candidates. Retrieval uses scope, query relevance, confidence, recency, reinforcement, and contradictions. Current user instructions remain authoritative on conflict.

Adaptive execution is bounded and failure-isolated. Live turns skip trivial input and use timeouts. Project and session learners cap source material and maintain replay-safe cursors. Secret/private-content gates run before evidence persistence. Existing version-3 correction state remains readable because adaptive metadata is optional.

User-facing control surfaces expose status, readable inspection, rejection, export through existing portability, and adaptive on/off state. Diagnostics are bounded and inspectable rather than emitted as normal TUI noise.
