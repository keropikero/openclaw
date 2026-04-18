/**
 * Proactive Compaction Trigger
 *
 * BEFORE every model request, checks if the message history has grown
 * too large and proactively compacts — avoiding wasted API calls on
 * `context_too_long` errors.
 *
 * Analogue: claw-code/CC's `crates/core/src/query.rs` does:
 * ```rust
 * if session.last_input_tokens > 0 && token_budget.should_compact(&inputs) {
 *     compact_session(session);
 * }
 * ```
 *
 * This module provides:
 * - `shouldCompact(...)` → boolean — check if proactive compaction should fire
 * - `proactiveCompact(...)` → { messages, summary, compacted } — perform compaction
 *
 * Injection point: call `shouldCompact` before `activeSession.prompt()` in
 * `src/agents/pi-embedded-runner/run/attempt.ts` (around line 1595, right
 * before the `activeSession.prompt(effectivePrompt)` call).
 */

import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  estimateMessagesTokens,
  pruneHistoryForContextShare,
  resolveContextWindowTokens,
  SAFETY_MARGIN,
  SUMMARIZATION_OVERHEAD_TOKENS,
} from "./compaction.js";

const log = createSubsystemLogger("proactive-compact");

/* ── Config helpers ──────────────────────────────────────────────────────── */

export interface ProactiveCompactionConfig {
  /** Enable proactive compaction. Default: true */
  enabled?: boolean;
  /** Compact when this fraction of the usable context window is consumed. Default: 0.7 */
  threshold?: number;
  /** Tokens reserved for the model's response. Default: 4096 */
  reserveTokens?: number;
  /** Tokens to keep for the most recent messages (never summarized). Default: 8192 */
  keepRecentTokens?: number;
  /** Max share of context for history (0.1–0.9). Default: 0.5 */
  maxHistoryShare?: number;
}

/**
 * Compute the token budget threshold for proactive compaction.
 *
 * Formula:
 *   usableContext = maxContext - (reserveTokens + SUMMARIZATION_OVERHEAD_TOKENS)
 *   triggerAt     = usableContext × threshold
 *
 * If current token count > triggerAt → should compact.
 */
function computeProactiveThreshold(params: {
  maxContextTokens: number;
  threshold: number;
  reserveTokens: number;
  keepRecentTokens: number;
}): number {
  const {
    maxContextTokens,
    threshold,
    reserveTokens,
    keepRecentTokens: _keepRecentTokens,
  } = params;
  // Usable context after reserving space for response and summarization overhead
  const usableContext =
    maxContextTokens - Math.ceil(reserveTokens * SAFETY_MARGIN) - SUMMARIZATION_OVERHEAD_TOKENS;
  // The history share controls how much of usable context is for history
  const historyBudget = Math.max(1, Math.floor(usableContext * 0.5));
  return Math.max(1, Math.floor(historyBudget * threshold));
}

/* ── Core logic ──────────────────────────────────────────────────────────── */

/**
 * Determine whether proactive compaction should be triggered.
 *
 * Returns `true` when:
 * - `config.enabled` is not `false` (default true)
 * - current token estimate > (maxContext × maxHistoryShare × config.threshold)
 *
 * Uses the same `estimateMessagesTokens` function as `compactSession`,
 * ensuring consistent token estimation.
 */
export function shouldCompact(
  messages: AgentMessage[],
  maxContextTokens: number,
  config: ProactiveCompactionConfig,
): boolean {
  if (config.enabled === false) {
    return false;
  }

  if (messages.length <= 2) {
    // Need at least a system message + one exchange to compact
    return false;
  }

  const threshold = config.threshold ?? 0.7;
  const _maxHistoryShare = config.maxHistoryShare ?? 0.5;
  const reserveTokens = config.reserveTokens ?? 4096;
  const keepRecentTokens = config.keepRecentTokens ?? 8192;

  const triggerTokens = computeProactiveThreshold({
    maxContextTokens,
    threshold,
    reserveTokens,
    keepRecentTokens,
  });

  const currentTokens = estimateMessagesTokens(messages);

  if (currentTokens > triggerTokens) {
    log.debug(
      `proactive compact triggered: ${currentTokens} tokens > ${triggerTokens} threshold ` +
        `(${Math.round((currentTokens / maxContextTokens) * 100)}% of max)`,
    );
    return true;
  }

  return false;
}

/**
 * Run proactive compaction on the message history.
 *
 * Uses `pruneHistoryForContextShare` to drop oldest messages when the
 * history exceeds the budget. Unlike reactive compaction (which waits
 * for an API error), this happens before the request is sent.
 *
 * Returns the compacted messages array and metadata.
 */
export function proactiveCompact(
  messages: AgentMessage[],
  maxContextTokens: number,
  config: ProactiveCompactionConfig,
): {
  messages: AgentMessage[];
  droppedMessages: number;
  droppedTokens: number;
  keptTokens: number;
  compacted: boolean;
} {
  if (!shouldCompact(messages, maxContextTokens, config)) {
    return {
      messages,
      droppedMessages: 0,
      droppedTokens: 0,
      keptTokens: estimateMessagesTokens(messages),
      compacted: false,
    };
  }

  const maxHistoryShare = config.maxHistoryShare ?? 0.5;

  log.info(
    `proactive compact: ${messages.length} messages, ~${estimateMessagesTokens(messages)} tokens → pruning`,
  );

  const pruneResult = pruneHistoryForContextShare({
    messages,
    maxContextTokens,
    maxHistoryShare,
  });

  log.info(
    `proactive compact result: ${pruneResult.messages.length} messages kept ` +
      `(${pruneResult.keptTokens} tokens), ${pruneResult.droppedMessages} messages dropped ` +
      `(${pruneResult.droppedTokens} tokens) across ${pruneResult.droppedChunks} chunks`,
  );

  return {
    messages: pruneResult.messages,
    droppedMessages: pruneResult.droppedMessages,
    droppedTokens: pruneResult.droppedTokens,
    keptTokens: pruneResult.keptTokens,
    compacted: pruneResult.droppedMessages > 0,
  };
}

/* ── Token estimator wrapper (compatibility with compactSession) ─────────── */

/**
 * Thin wrapper around `estimateMessagesTokens` for consistent usage
 * across both proactive and reactive compaction paths.
 */
export const tokenEstimator = estimateMessagesTokens;

/**
 * Resolve the model's context window, falling back to DEFAULT_CONTEXT_TOKENS.
 * Convenience re-export for callers who don't want to import from compaction.ts.
 */
export const resolveContextWindow = resolveContextWindowTokens;
