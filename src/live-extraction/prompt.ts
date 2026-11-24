/**
 * Live-extraction Markdown prompt loading and rendering.
 *
 * The initial extraction suffix and the bounded corrective suffix (used after a
 * natural stop) live in two packaged Markdown files. Placeholders are replaced
 * in a single pass, so a replacement value can never trigger recursive
 * expansion, and an unknown placeholder fails closed instead of being sent to
 * the model verbatim.
 */

import { readFileSync } from "node:fs";

/** Packaged initial-suffix URL, resolved next to the compiled module. */
export const LIVE_PROMPT_URL = new URL("../../prompts/extraction/live.md", import.meta.url);

/** Packaged corrective-suffix URL. */
export const LIVE_REPROMPT_URL = new URL(
  "../../prompts/extraction/live-reprompt.md",
  import.meta.url
);

/** Packaged reasoning-economy guidance URL (injected when `extractionDraftOnce` is on). */
export const DRAFT_ONCE_URL = new URL("../../prompts/extraction/draft-once.md", import.meta.url);

/** Read the packaged reasoning-economy guidance. */
export function loadDraftOncePrompt(url: URL = DRAFT_ONCE_URL): string {
  return readSection(url, "draft-once");
}

/** Placeholders accepted by the live prompt template. */
export interface LivePromptInputs {
  RETAIN_MISSION: string;
  DRAFT_ONCE: string;
  ENTITY_LABELS: string;
  SESSION_CONTEXT: string;
  PROJECT: string;
  CWD: string;
  CHUNK_ID: string;
  SOURCE_MAPPING: string;
  /** Exact memory tool schemas; the only channel that always reaches the model. */
  TOOL_SCHEMAS: string;
}

/** Rendered initial and corrective extraction suffixes. */
export interface LivePrompt {
  main: string;
  reprompt: string;
}

export type LivePromptErrorCode = "invalid-input" | "read-failed";

/** Typed prompt loading/rendering failure. */
export class LivePromptError extends Error {
  readonly code: LivePromptErrorCode;

  constructor(code: LivePromptErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LivePromptError";
    this.code = code;
  }
}

const PLACEHOLDER_RE = /\{\{([A-Z0-9_]+)\}\}/g;

/** Read one prompt section, failing closed on an empty or unreadable file. */
function readSection(url: URL, label: string): string {
  let markdown: string;
  try {
    markdown = readFileSync(url, "utf8");
  } catch (error) {
    throw new LivePromptError("read-failed", `failed to read live ${label} ${String(url)}`, {
      cause: error,
    });
  }
  const trimmed = markdown.trim();
  if (trimmed.length === 0) {
    throw new LivePromptError("invalid-input", `live ${label} section is empty`);
  }
  return trimmed;
}

/** Read both packaged prompt sections, or explicit Markdown file URLs. */
export function loadLivePrompt(
  mainUrl: URL = LIVE_PROMPT_URL,
  repromptUrl: URL = LIVE_REPROMPT_URL
): LivePrompt {
  return {
    main: readSection(mainUrl, "prompt"),
    reprompt: readSection(repromptUrl, "reprompt"),
  };
}

function renderSection(template: string, inputs: LivePromptInputs): string {
  return template.replace(PLACEHOLDER_RE, (_match, name: string) => {
    const value = (inputs as unknown as Record<string, string | undefined>)[name];
    if (value === undefined) {
      throw new LivePromptError("invalid-input", `missing live prompt variable {{${name}}}`);
    }
    return value;
  });
}

/** Render both suffixes from one template, replacing each placeholder once. */
export function renderLivePrompt(inputs: LivePromptInputs, template?: LivePrompt): LivePrompt {
  const resolved = template ?? loadLivePrompt();
  return {
    main: renderSection(resolved.main, inputs),
    reprompt: renderSection(resolved.reprompt, inputs),
  };
}
