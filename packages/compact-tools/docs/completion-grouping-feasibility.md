# Completion grouping feasibility

Stock Pi 1.10.0 constructs `CustomMessageComponent` with a `Spacer(1)` before the registered custom renderer. A renderer returning a component with no lines cannot absorb that sibling spacer. The stock-host evidence test groups synthetic completion content into a tool row, but replay adds a blank transcript row. A second committed probe forwards invalidation from a grouped synthetic Agent component and confirms the head repaints. A separate disposable probe also passed with the real `AgentCallView`; it is not committed because packages must not import one another. Neither probe establishes full subagent delivery or replay correctness.

Possible approaches, not implemented:

- A visible custom message keeps model delivery and its renderer can forward its content to a group head, but its unconditional spacer remains, including on replay. Returning an empty renderer cannot remove it.
- A hidden custom message could retain model delivery without that visible message component, while a separately rendered activity item displays the completion. This changes presentation and replay coordination, especially when no eligible tool row exists, and needs an explicit decision about wakeup visibility.
- A tool result can carry visible content in an existing Agent row and reach the parent model while that tool call is still pending. It cannot retroactively update the already-settled tool result for a background, scheduled, or RPC completion, and it does not replace the existing steer delivery and batching semantics.
- A standalone entry renderer or transient UI can avoid a custom-message spacer, but a separate entry is not the requested grouped activity and transient UI alone does not preserve transcript replay. Neither replaces parent-model delivery.

No core changes, hidden wakeups, or alternate completion delivery are made here.
