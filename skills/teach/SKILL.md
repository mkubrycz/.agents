---
name: teach
description: "Explain a subsystem, change, or concept plainly so a person understands what it is, how it works, and why it is built that way. Use for 'teach me this', 'help me really understand X', or 'explain this change or subsystem to me'."
---

# Teach

Explain what a thing is, how it works, and why it is built that way in one plain account at the person's pace. The goal is understanding, not changing code.

1. Pick the few ideas the person should leave with based on why they are asking and what they already know from the conversation. Skip what they already know.
2. Read the code for how it works, and check commit or PR history when design rationale matters. Preserve uncertainty from the record (keep inferences distinct from documented facts).
3. Start with a plain definition and tie it to the case in front of you. Explain the mechanism and walk through a concrete flow rather than listing functions and constants. Give the smallest complete answer first, then add depth when asked.
4. Keep it conversational: no quizzes, pacing theater, or meta-framing labels ("the key insight", "at its core", "this is the tricky part"). Offer threads worth going deeper on at the end.
5. Show code, diffs, or a compact diagram when a visual clarifies the mechanism faster than prose.
