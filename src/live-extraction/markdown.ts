/**
 * Shared Markdown fencing and outline hygiene for verbatim content (thinking,
 * tool output, source excerpts, prompts), so a body can never close its own
 * fence early or hijack the document's heading structure.
 */

/** Fence at least four backticks and one longer than any backtick run in `body`. */
function fenceFor(body: string): string {
  let longest = 0;
  for (const match of body.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  return "`".repeat(Math.max(4, longest + 1));
}

/** `body` verbatim inside a fence, optionally carrying an info string. */
export function fenced(body: string, label = ""): string {
  const fence = fenceFor(body);
  return [`${fence}${label}`, body, fence].join("\n");
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const ATX_HEADING = /^( {0,3})(#{1,6})(?=\s|$)/;

/**
 * Clamp ATX heading levels to at least `minLevel`, so verbatim text rendered
 * under a subheading cannot outrank it. Fenced code blocks are copied
 * untouched (a `# comment` inside them is not a heading); every other line is
 * byte-identical apart from the hashes of a shallower heading. Setext
 * headings are left as-is.
 */
export function demoteHeadings(text: string, minLevel: number): string {
  const floor = Math.min(6, Math.max(1, Math.trunc(minLevel)));
  const pad = "#".repeat(floor);
  let open: { char: string; length: number } | null = null;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (open) {
      const close = FENCE_CLOSE.exec(line)?.[1] ?? "";
      // A fence only closes on its own character, at least as long as the opener.
      if (close.length >= open.length && close.startsWith(open.char)) open = null;
      lines.push(line);
      continue;
    }
    const fence = FENCE_OPEN.exec(line)?.[1];
    if (fence) {
      open = { char: fence.slice(0, 1), length: fence.length };
      lines.push(line);
      continue;
    }
    const heading = ATX_HEADING.exec(line);
    const indent = heading?.[1];
    const hashes = heading?.[2];
    if (indent === undefined || hashes === undefined) {
      lines.push(line);
      continue;
    }
    const body = line.slice(indent.length + hashes.length);
    lines.push(hashes.length >= floor ? line : `${indent}${pad}${body}`);
  }
  return lines.join("\n");
}

/**
 * {@link demoteHeadings} for rendered lines: a model-authored value can span
 * lines, so the block is demoted as a whole and its fences and list
 * indentation stay as written.
 */
export function demotedLines(lines: readonly string[], minLevel: number): string[] {
  return demoteHeadings(lines.join("\n"), minLevel).split("\n");
}
