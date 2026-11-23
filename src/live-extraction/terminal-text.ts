/**
 * Terminal-safe text helpers for CLI output and TUI rendering.
 *
 * Model- and session-produced text is stripped of terminal controls before it
 * reaches a terminal, so it can never operate one.
 */

import { sanitizeLine } from "../extraction-usage";

/**
 * Strip terminal controls rather than allowing model output to operate the
 * terminal.
 */
export function displayText(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally remove terminal controls
  return text.replace(/[\x00-\x08\x0B-\x0D\x0E-\x1F\x7F-\x9F\uFFF9-\uFFFB]/g, "");
}

/** Strip terminal controls and normalize line breaks for one single-line field. */
export function displayLine(text: string): string {
  return sanitizeLine(text);
}
