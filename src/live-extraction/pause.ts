/**
 * Durable extraction-pause flag.
 *
 * The pause is a runtime toggle (/hindsight extract-pause), but the extension
 * reloads its config from disk on startup: an in-memory-only flag would be
 * silently lost there and extraction would start again. This marker survives
 * reloads; the config/env setting still applies on its own.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "../data-dir";

function pauseFlagPath(): string {
  return join(getDataDir(), "extraction-paused");
}

/** Whether extraction is paused on disk (independent of config/env). */
export function readExtractionPauseFlag(): boolean {
  try {
    return existsSync(pauseFlagPath());
  } catch {
    return false;
  }
}

/** Persist or clear the pause. Best-effort: never throw into a command path. */
export function writeExtractionPauseFlag(paused: boolean): void {
  try {
    if (paused) {
      // The data dir may not exist yet on a fresh install (getDataDir is only a
      // path primitive), so create it before the first marker write.
      mkdirSync(getDataDir(), { recursive: true });
      writeFileSync(pauseFlagPath(), JSON.stringify({ paused: true }), "utf8");
    } else if (existsSync(pauseFlagPath())) {
      rmSync(pauseFlagPath());
    }
  } catch {
    // The in-memory flag still applies for this run.
  }
}
