/**
 * The one place this package reaches into Pi's own codemode runtime.
 *
 * The host's `dist/extensions/codemode/execute.js` already implements the whole
 * script pipeline: `// @options:` parsing, the 256 MiB VM heap cap, the
 * arrival-order worker admission queue (`PI_CODEMODE_MAX_WORKERS`), nested-call
 * rows with durations and errors, output capture and truncation, and the
 * `Script completed` / `Script failed` header. Re-owning any of that here would
 * be a copy that drifts, so the extraction executor calls it instead.
 *
 * Pi's package `exports` map publishes only `.` and `./rpc-entry`, so extension
 * modules are reachable by file URL through `getPackageDir()` only. This is the
 * same seam Nautilus uses (pi-packrat `packages/nautilus/renderer.ts`); an
 * upstream `./extensions/codemode` subpath would retire it.
 *
 * Failure is loud: a host without the module, with an unexpected module shape,
 * with unreadable installation metadata, or outside
 * {@link SUPPORTED_HOST_RANGE} raises a clear error that names the
 * pi-coding-agent version it found, rather than silently running a private,
 * weaker copy of the pipeline or guessing at an unverified host's behavior.
 *
 * The module is imported through a query-suffixed specifier, so this loader owns
 * a separate instance (and therefore a separate worker admission queue) from the
 * foreground `codemode` tool. Each instance is still bounded by
 * `PI_CODEMODE_MAX_WORKERS`; the process-wide worst case is twice that bound
 * while both routes run.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { getPackageDir, VERSION } from "@earendil-works/pi-coding-agent";

/** Nested-call row Pi's codemode wrapper keeps for the outer result. */
export interface HostCodemodeCall {
  id: string;
  name: string;
  args: string;
  status: "running" | "ok" | "error" | "cancelled";
  durationMs?: number;
  error?: string;
}

/** `details` of a result from Pi's codemode wrapper. */
export interface HostCodemodeDetails {
  calls: HostCodemodeCall[];
  fullOutputPath?: string;
}

export interface HostCodemodeInput {
  code: string;
}

/** Pi's `executeCodemode`, as the extraction executor calls it. */
export type HostExecuteCodemode = (
  toolCallId: string,
  input: HostCodemodeInput,
  signal: AbortSignal | undefined,
  onUpdate: ((result: AgentToolResult<HostCodemodeDetails>) => void) | undefined,
  ctx: ExtensionToolContext | undefined,
  options?: Record<string, unknown>
) => Promise<AgentToolResult<HostCodemodeDetails>>;

const EXECUTE_MODULE_PARTS = ["dist", "extensions", "codemode", "execute.js"] as const;

/**
 * Query suffix that gives this loader its own module instance. It is the only
 * place the suffix may appear: the foreground tool keeps the plain file URL.
 *
 * Bun canonicalizes a `file:` URL to its path and drops the query, so the
 * specifier must be an absolute path on POSIX. Node accepts the same path
 * specifier. On Windows both runtimes only accept a `file:` URL here; Node
 * honors its query, while Bun's Windows runtime may still share the instance.
 */
const EXECUTE_MODULE_QUERY = "?epimetheus-live-extraction";

function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? `${error.message} (${code})` : error.message;
}

/**
 * pi-coding-agent minors whose codemode module surface this loader was verified
 * against: 1.4.0 and 1.5.2 expose the same `executeCodemode` shape, options, and
 * output limits. Every new minor needs its own audit before this range widens:
 * a `typeof` check validates the export, not the private semantics (capture
 * limits, truncation, temp files, globals) this route relies on. Inside an
 * audited minor a changed shape still fails loudly below; outside the range
 * nothing is assumed, so a version that was never checked refuses to run
 * extraction scripts instead of writing files or spilling output on a guess.
 * This bound is about the module the loader reaches into; the package's own peer
 * range for the rest of the extension is narrower (1.5.2+).
 */
export const SUPPORTED_HOST_RANGE = ">=1.4.0 <1.6.0";

/** Throw with the detected version when `version` is outside {@link SUPPORTED_HOST_RANGE}. */
export function assertSupportedHostVersion(version: string): void {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  const major = match === null ? Number.NaN : Number(match[1]);
  const minor = match === null ? Number.NaN : Number(match[2]);
  if (major === 1 && minor >= 4 && minor < 6) return;
  throw new Error(
    `live extraction supports pi-coding-agent ${SUPPORTED_HOST_RANGE}; this host is ` +
      `${version} (${getPackageDir()}). The codemode executor's behavior (capture limits, ` +
      "truncation, temp files, and globals) was only verified inside that range; upgrade or " +
      "downgrade pi, or remove the codemode route from live extraction."
  );
}

/**
 * The version of the pi-coding-agent install `getPackageDir()` selected.
 *
 * Any metadata failure fails closed with the underlying error. The imported API's
 * version is never a substitute: it would launder an unreadable, corrupt, or
 * mixed install into "supported".
 */
async function installedHostVersion(packageDir: string): Promise<string> {
  const manifest = join(packageDir, "package.json");
  let raw: string;
  try {
    raw = await readFile(manifest, "utf8");
  } catch (error) {
    throw new Error(
      `live extraction cannot read the selected pi-coding-agent manifest ${manifest}: ` +
        `${errorDetail(error)}. Its version is never ` +
        `guessed from the imported API, so an unverifiable install cannot run in the ` +
        `${SUPPORTED_HOST_RANGE} range; repair the install or remove the codemode route ` +
        "from live extraction.",
      { cause: error }
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `live extraction cannot parse the selected pi-coding-agent manifest ${manifest}: ` +
        `${errorDetail(error)}. Its version is never ` +
        `guessed from the imported API, so an unverifiable install cannot run in the ` +
        `${SUPPORTED_HOST_RANGE} range; repair the install or remove the codemode route ` +
        "from live extraction.",
      { cause: error }
    );
  }
  const version = (parsed as { version?: unknown }).version;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(
      `live extraction cannot read a version from the selected pi-coding-agent manifest ` +
        `${manifest}. Its version is never guessed from the imported API, so an ` +
        `unverifiable install cannot run in the ${SUPPORTED_HOST_RANGE} range; repair the ` +
        "install or remove the codemode route from live extraction."
    );
  }
  return version;
}

let loaded: Promise<HostExecuteCodemode> | undefined;

/**
 * Pi's `executeCodemode`, imported once per process.
 *
 * The import is lazy so a session that never runs an extraction script never
 * pays for the sandbox runtime, and cached so a retry does not re-import.
 */
export function loadHostCodemode(): Promise<HostExecuteCodemode> {
  loaded ??= importHostCodemode();
  return loaded;
}

async function importHostCodemode(): Promise<HostExecuteCodemode> {
  const packageDir = getPackageDir();
  const filePath = join(packageDir, ...EXECUTE_MODULE_PARTS);
  const fileUrl = pathToFileURL(filePath).href;
  const url = `${fileUrl}${EXECUTE_MODULE_QUERY}`;
  const specifier = process.platform === "win32" ? url : `${filePath}${EXECUTE_MODULE_QUERY}`;
  const version = await installedHostVersion(packageDir);
  assertSupportedHostVersion(version);
  if (version !== VERSION) {
    throw new Error(
      `live extraction would load the codemode executor from the pi-coding-agent ${version} ` +
        `install at ${packageDir}, but its own API comes from ${VERSION}. ` +
        "Mixed installs are not supported; resolve one pi-coding-agent version for both."
    );
  }
  let module: unknown;
  try {
    module = await import(specifier);
  } catch (error) {
    throw new Error(
      `live extraction needs Pi's codemode executor, but ${url} could not be imported ` +
        `(pi-coding-agent ${version}): ${error instanceof Error ? error.message : String(error)}. ` +
        "Upgrade Pi or remove the codemode route from live extraction; there is no private fallback.",
      { cause: error }
    );
  }
  const executeCodemode = (module as { executeCodemode?: unknown }).executeCodemode;
  if (typeof executeCodemode !== "function") {
    throw new Error(
      `live extraction needs Pi's codemode executor, but ${url} does not export ` +
        `executeCodemode (pi-coding-agent ${version}). ` +
        "This host is too old or its codemode module changed shape; there is no private fallback."
    );
  }
  return executeCodemode as HostExecuteCodemode;
}

/** Test seam: forget the cached import so a fresh resolution is attempted. */
export function resetHostCodemodeLoaderForTests(): void {
  loaded = undefined;
}
