/**
 * Micro-Compact for Oversized Tool Results
 *
 * BEFORE any tool result message is appended to history, checks if the
 * content exceeds a size threshold and truncates it. This prevents a
 * single oversized tool output from blowing up the context budget.
 *
 * Analogue: claw-code/CC's `crates/core/src/query.rs` does:
 * ```rust
 * const MICRO_COMPACT_THRESHOLD: usize = 10_000;  // 10KB
 * fn micro_compact(content: String) -> String {
 *     if content.len() > MICRO_COMPACT_THRESHOLD {
 *         let mut truncated = content[..MICRO_COMPACT_THRESHOLD].to_string();
 *         truncated.push_str("\n...[truncated]");
 *         truncated
 *     } else {
 *         content
 *     }
 * }
 * ```
 *
 * Injection point: call `microCompactToolResult` in the tool result
 * processing pipeline — where tool outputs are serialized into
 * `AgentMessage` objects before being appended to session history.
 *
 * Specifically: in tool result handlers (e.g., `pi-embedded-subscribe.handlers.tools.ts`
 * `emitToolResultOutput`, or the `toolResult` message construction path).
 */

import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("micro-compact");

/**
 * Default threshold: 10KB of text content.
 * Beyond this, a single tool result is too large and will dominate
 * the context window.
 */
export const DEFAULT_MICRO_COMPACT_THRESHOLD = 10_240;

export const MICRO_COMPACT_TRUNCATION_MARKER =
  "\n\n⚠️ [Content truncated at 10KB — use file read tool with offset/limit " +
  "to read more, or request specific sections]";

/**
 * Truncate a tool result if it exceeds the threshold.
 *
 * Uses the same threshold-based truncation as tool-result-truncation.ts
 * but with a fixed small threshold instead of context-window-relative sizing.
 * This is a "first line of defense" before the regular tool result
 * truncation pipeline kicks in.
 *
 * If content is a string: truncates directly.
 * If content is an array of content blocks: truncates text blocks.
 */
export function microCompactToolResult(
  content: string | unknown[],
  threshold = DEFAULT_MICRO_COMPACT_THRESHOLD,
): { content: string | unknown[]; truncated: boolean; originalSize: number } {
  if (typeof content === "string") {
    return microCompactString(content, threshold);
  }

  if (Array.isArray(content)) {
    return microCompactContentBlocks(content, threshold);
  }

  return { content, truncated: false, originalSize: 0 };
}

function microCompactString(
  content: string,
  threshold: number,
): { content: string; truncated: boolean; originalSize: number } {
  if (content.length <= threshold) {
    return { content, truncated: false, originalSize: content.length };
  }

  const truncated = content.slice(0, threshold) + MICRO_COMPACT_TRUNCATION_MARKER;

  log.debug(
    `micro-compact: tool result ${content.length} chars → ${truncated.length} chars ` +
      `(threshold: ${threshold})`,
  );

  return {
    content: truncated,
    truncated: true,
    originalSize: content.length,
  };
}

function microCompactContentBlocks(
  blocks: unknown[],
  threshold: number,
): { content: unknown[]; truncated: boolean; originalSize: number } {
  let truncated = false;
  const originalSize = blocks.reduce(
    (sum: number, b) =>
      sum +
      (typeof b === "object" &&
      b !== null &&
      "text" in b &&
      typeof (b as { text?: unknown }).text === "string"
        ? (b as { text: string }).text.length
        : 0),
    0,
  );

  if (originalSize <= threshold) {
    return { content: blocks, truncated: false, originalSize };
  }

  let remaining = threshold;
  const result: unknown[] = [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") {
      result.push(block);
      continue;
    }

    const typedBlock = block as { type?: unknown; text?: unknown; [key: string]: unknown };
    if (typedBlock.type === "text" && typeof typedBlock.text === "string") {
      if (remaining <= 0) {
        // Already hit the threshold, skip remaining text blocks
        continue;
      }

      const text = typedBlock.text;
      if (text.length <= remaining) {
        result.push(block);
        remaining -= text.length;
      } else {
        // Truncate this text block
        result.push({
          ...typedBlock,
          text: text.slice(0, remaining) + MICRO_COMPACT_TRUNCATION_MARKER,
        });
        truncated = true;
        remaining = 0;
      }
    } else {
      // Non-text blocks (images, etc.) pass through
      result.push(block);
    }
  }

  if (truncated || originalSize > threshold) {
    log.debug(`micro-compact: tool result blocks ${originalSize} total chars → truncated`);
    return {
      content: result,
      truncated: true,
      originalSize,
    };
  }

  return { content: blocks, truncated: false, originalSize };
}

/**
 * Check if a tool result should be micro-compacted.
 * Fast path: just check the size without truncating.
 */
export function shouldMicroCompact(
  content: string | unknown[],
  threshold = DEFAULT_MICRO_COMPACT_THRESHOLD,
): boolean {
  if (typeof content === "string") {
    return content.length > threshold;
  }
  if (Array.isArray(content)) {
    let total = 0;
    for (const b of content) {
      if (
        b &&
        typeof b === "object" &&
        "text" in b &&
        typeof (b as { text?: unknown }).text === "string"
      ) {
        total += (b as { text: string }).text.length;
      }
    }
    return total > threshold;
  }
  return false;
}
