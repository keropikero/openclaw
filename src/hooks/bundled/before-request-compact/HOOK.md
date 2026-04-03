# before-request-compact

**Type:** built-in proactive compaction guard  
**Trigger:** fires before every LLM request in the embedded pi agent loop  
**Purpose:** prevent `context_too_long` API errors by compacting message history proactively

## Problem

OpenClaw previously compacted REACTIVELY — only after the API returned a `context_too_long` error. This wastes an API call every single time compaction is needed. In a session that burned through 1.9M tokens (9.5 context windows), this is unacceptable.

## Solution

A guard check runs **before** every `activeSession.prompt()` call:

```typescript
// In src/agents/pi-embedded-runner/run/attempt.ts
// (~line 1595, before activeSession.prompt(effectivePrompt))

const maxContext = resolveContextWindowTokens(model);
const compactConfig: ProactiveCompactionConfig = {
  enabled: config?.compaction?.proactiveCompactEnabled ?? true,
  threshold: config?.compaction?.proactiveCompactThreshold ?? 0.7,
  reserveTokens: config?.compaction?.reserveTokens,
  keepRecentTokens: config?.compaction?.keepRecentTokens,
  maxHistoryShare: config?.compaction?.maxHistoryShare,
};

if (shouldCompact(activeSession.messages, maxContext, compactConfig)) {
  const result = proactiveCompact(activeSession.messages, maxContext, compactConfig);
  if (result.compacted) {
    activeSession.agent.replaceMessages(result.messages);
  }
}
```

## Configuration

```yaml
# openclaw.yaml
defaults:
  compaction:
    proactiveCompactEnabled: true      # default: true
    proactiveCompactThreshold: 0.7     # default: 0.7 (compact at 70% of usable context)
    microCompactThreshold: 10240       # default: 10240 (10KB tool result truncation)
    reserveTokens: 4096                # existing: response buffer
    keepRecentTokens: 8192             # existing: recent messages to preserve
    maxHistoryShare: 0.5               # existing: history share of context
```

## Micro-Compact

Oversized tool results are truncated at 10KB (configurable) before being appended to history:

```typescript
const result = microCompactToolResult(toolOutputContent, threshold);
if (result.truncated) {
  // Use the truncated content for the tool result message
}
```

Injection point: `src/agents/pi-embedded-subscribe.handlers.tools.ts` in `emitToolResultOutput`,
or the `toolResult` message construction path — before the content is serialized into an
`AgentMessage` and appended to session history.

## How It Works

1. **Estimate** current message token count using `estimateMessagesTokens` (same function used by `compactSession`)
2. **Compare** against computed threshold: `historyBudget × threshold` where `historyBudget = usableContext × maxHistoryShare`
3. **If exceeded**: call `pruneHistoryForContextShare` to drop oldest message chunks
4. **Proceed** with the LLM request — now safely within context limits

This mirrors the approach in claw-code/CC's `crates/core/src/query.rs`:
```rust
if session.last_input_tokens > 0 && token_budget.should_compact(&inputs) {
    compact_session(session);
}
```

## Safety

- Uses `SAFETY_MARGIN = 1.2x` (20% buffer) to compensate for token estimation inaccuracy
- Respects existing `keepRecentTokens` budget — recent turns are never summarized away
- Preserves tool_use/tool_result pairing via `repairToolUseResultPairing`
- Works alongside existing reactive compaction (belt and suspenders)
- Loop detection from `compaction-safeguard.ts` still applies (4x compaction with no progress → abort)
