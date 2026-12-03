/** Read-only extraction diagnostics for the selected extraction method. */

import type { HindsightConfig } from "../config";
import { createLiveExtractStatusSubcommand } from "../live-extraction/commands";
import type { Subcommand } from "./types";

/**
 * The only supported custom method with saved extraction artifacts is
 * `main-agent-live`; ordinary Retain has no local extraction queue.
 */
export function createExtractStatusSubcommand(config: HindsightConfig): Subcommand {
  const live = createLiveExtractStatusSubcommand(config);
  return {
    description: "Show saved extraction usage and queue status (read-only, no network)",
    handler: live.handler,
  };
}
