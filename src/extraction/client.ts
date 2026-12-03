import type { HindsightClient } from "@vectorize-io/hindsight-client";
import type { BankExtractionInputs } from "./types";

export interface BankExtractionInputsResult {
  success: boolean;
  inputs?: BankExtractionInputs;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Light shape check at the transport boundary. Deep label validation belongs to
 * `extraction/labels.ts`; this only turns the resolved bank-config value into
 * the `BankExtractionInputs.entityLabels` array shape.
 */
function rawEntityLabels(
  value: unknown
): { ok: true; entityLabels: Array<Record<string, unknown>> } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, entityLabels: [] };
  const list = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.attributes)
      ? value.attributes
      : null;
  if (!list) {
    return {
      ok: false,
      error:
        "bank config entity_labels must be a list of label groups or an object with attributes",
    };
  }
  const entityLabels: Array<Record<string, unknown>> = [];
  for (const entry of list) {
    if (!isRecord(entry)) {
      return { ok: false, error: "bank config entity_labels entries must be objects" };
    }
    entityLabels.push(entry);
  }
  return { ok: true, entityLabels };
}

/** Fetch current effective bank inputs without extraction or import work. */
export async function getBankExtractionInputs(
  client: Pick<HindsightClient, "getBankConfig">,
  bankId: string,
  options: { signal?: AbortSignal; timeoutMs?: number; formatError: (error: unknown) => string }
): Promise<BankExtractionInputsResult> {
  const { signal, timeoutMs = 5000, formatError } = options;
  const controller = new AbortController();
  let timedOut = false;

  let abortHandler: (() => void) | undefined;
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      abortHandler = () => controller.abort();
      signal.addEventListener("abort", abortHandler);
    }
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const response = await client.getBankConfig(bankId, {
      signal: controller.signal,
    });
    const config = response.config ?? {};
    const mission = config.retain_mission;
    if (mission !== undefined && mission !== null && typeof mission !== "string") {
      return { success: false, error: "bank config retain_mission must be a string" };
    }
    const labels = rawEntityLabels(config.entity_labels);
    if (!labels.ok) return { success: false, error: labels.error };
    return {
      success: true,
      inputs: {
        retainMission: typeof mission === "string" ? mission : "",
        entityLabels: labels.entityLabels,
      },
    };
  } catch (e) {
    if (controller.signal.aborted) {
      if (timedOut) {
        return { success: false, error: `Operation timed out after ${timeoutMs}ms` };
      }
      return { success: false, error: "Operation cancelled" };
    }
    return { success: false, error: formatError(e) };
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (abortHandler) {
      signal?.removeEventListener("abort", abortHandler);
    }
  }
}
