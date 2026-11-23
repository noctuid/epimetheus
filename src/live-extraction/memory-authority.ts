/**
 * Per-attempt authorization for the live-extraction memory handlers.
 *
 * The attempt's memory domain issues exactly one capability when the extraction
 * loop creates its dispatcher. The direct tool-call route and the codemode
 * sandbox bridge both call the shared handlers with it; any other caller —
 * another extension, a foreground session, a stray import — has no capability
 * and is denied before any staged state is read.
 *
 * Deliberately not authorization: an "extraction running" flag, a tool name in
 * the arguments, a `toolCallId` prefix, or a JSON-supplied token. The identity
 * of the object in this module's private set is the whole check.
 */

/** Opaque handle to one attempt's staged memory state. */
export interface MemoryAttemptCapability {
  readonly kind: "live-extraction-memory-attempt";
  /** Creation order within the process; diagnostics only, never trusted alone. */
  readonly attempt: number;
}

const issued = new WeakSet<object>();
let attempts = 0;

/** Issue one capability; only the attempt's domain and its bridge ever see it. */
export function issueMemoryAttemptCapability(): MemoryAttemptCapability {
  attempts += 1;
  const capability = Object.freeze({
    kind: "live-extraction-memory-attempt" as const,
    attempt: attempts,
  });
  issued.add(capability);
  return capability;
}

/** Whether `value` is a capability issued by this module and not yet released. */
export function isMemoryAttemptCapability(value: unknown): value is MemoryAttemptCapability {
  return typeof value === "object" && value !== null && issued.has(value);
}

/** Drop a capability when its attempt ends, so a retained reference stops working. */
export function releaseMemoryAttemptCapability(capability: MemoryAttemptCapability): void {
  issued.delete(capability);
}
