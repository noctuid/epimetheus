/**
 * Hindsight client wrapper with timeout and error handling.
 */

import {
  type Budget,
  type Client,
  createClient,
  createConfig,
  type EntityInput,
  HindsightClient,
  HindsightError,
  type MemoryItemInput,
  type RecallResponse,
  type ReflectResponse,
  sdk,
} from "@vectorize-io/hindsight-client";
import type { HindsightConfig, ObservationScopes, TagGroupInput, TagsMatch } from "./config";
import { type BankExtractionInputsResult, getBankExtractionInputs } from "./extraction/client";

export interface RetainOptions {
  content: string;
  timestamp?: string;
  context?: string;
  tags?: string[];
  metadata?: Record<string, string>;
  documentId?: string;
  updateMode?: "replace" | "append";
  entities?: EntityInput[];
  /** Observation scopes for controlling how observations are consolidated. */
  observationScopes?: ObservationScopes;
}

export interface RecallOptions {
  query: string;
  tags?: string[];
  tagsMatch?: TagsMatch;
  tagGroups?: TagGroupInput[];
  types?: ("world" | "experience" | "observation")[];
  budget?: Budget;
  maxTokens?: number | null;
}

export interface ReflectOptions {
  query: string;
  /** Filter memories by tags during reflection. If not specified, all memories are considered. */
  tags?: string[];
  /** How to match tags: 'any' (OR, includes untagged), 'all' (AND, includes untagged), 'any_strict' (OR, excludes untagged), 'all_strict' (AND, excludes untagged), 'exact' (tag set equality; no tags/null/empty tag list matches untagged memories). Default: 'any'. */
  tagsMatch?: TagsMatch;
  /** Budget level controlling how much effort to spend on retrieval and reasoning: 'low', 'mid', or 'high'.
   *  Default: 'low' (per Hindsight SDK). Reflect runs an agentic loop with up to 10 iterations
   *  of multi-tool search + LLM calls, so it is substantially slower than recall even at low budget. */
  budget?: Budget;
  // Not currently exposed (simplified HindsightClient wrapper doesn't support these;
  // the underlying ReflectRequest API supports fact_types, exclude_mental_models,
  // exclude_mental_model_ids, tag_groups, max_tokens, include, response_schema):
  // - fact_types / exclude_mental_models: can be added if the client SDK is updated
  //   or when switching to the generated SDK directly
  // - tag_groups: can be added for reflect similar to recall if needed but
  //   probably overly complex (seems unlikely LLM tool needs advanced tags)
  // - max_tokens: not currently configurable (default 4096 output)
  // - response_schema: not adding for now as structured output seems less useful
  //   for coding agent integration
  // - include: can be added later if needed (for trace, facts, chunks, etc.)
}

export class HindsightClientWrapper {
  private client: HindsightClient;
  private config: HindsightConfig;
  private rawClient: Client | undefined;

  constructor(config: HindsightConfig) {
    this.config = config;
    this.client = new HindsightClient({
      baseUrl: config.apiUrl,
      apiKey: config.apiKey,
    });
  }

  /** Raw generated client for endpoints the high-level client does not expose. */
  private getRawClient(): Client {
    if (!this.rawClient) {
      this.rawClient = createClient(createConfig({ baseUrl: this.config.apiUrl }));
    }
    return this.rawClient;
  }

  private authHeaders(): { authorization?: string } | undefined {
    return this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : undefined;
  }

  /**
   * Check server health by pinging the health endpoint.
   */
  async healthCheck(
    signal?: AbortSignal,
    timeoutMs: number = 5000
  ): Promise<{ success: boolean; error?: string }> {
    const controller = new AbortController();
    let timedOut = false;

    // Chain external abort signal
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

      const response = await fetch(`${this.config.apiUrl}/health`, {
        signal: controller.signal,
      });

      if (response.ok) {
        return { success: true };
      }
      return { success: false, error: `HTTP ${response.status}` };
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        if (timedOut) {
          return { success: false, error: `Operation timed out after ${timeoutMs}ms` };
        }
        return { success: false, error: "Operation cancelled" };
      }
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (abortHandler) {
        signal?.removeEventListener("abort", abortHandler);
      }
    }
  }

  /**
   * Query the Hindsight server version via the SDK's built-in getVersion API.
   * Chains the caller's abort signal and a timeout onto an internal controller
   * so the underlying request is cancelled on either trigger.
   */
  async getServerVersion(
    signal?: AbortSignal,
    timeoutMs: number = 5000
  ): Promise<{ success: boolean; version?: string; error?: string }> {
    const controller = new AbortController();
    let timedOut = false;

    // Chain external abort signal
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

      const data = await this.client.getVersion({ signal: controller.signal });
      const version = typeof data.api_version === "string" ? data.api_version : undefined;
      if (!version) {
        return { success: false, error: "missing api_version" };
      }
      return { success: true, version };
    } catch (e) {
      // The SDK wraps fetch aborts in HindsightError, so rely on our controller
      // state (rather than error type) to distinguish timeout vs. cancellation.
      if (controller.signal.aborted) {
        if (timedOut) {
          return { success: false, error: `Operation timed out after ${timeoutMs}ms` };
        }
        return { success: false, error: "Operation cancelled" };
      }
      return { success: false, error: this.formatError(e) };
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (abortHandler) {
        signal?.removeEventListener("abort", abortHandler);
      }
    }
  }

  /** Read the bank's current effective extraction inputs. */
  async getBankExtractionInputs(
    signal?: AbortSignal,
    timeoutMs: number = 5000
  ): Promise<BankExtractionInputsResult> {
    return getBankExtractionInputs(this.client, this.config.bankId, {
      signal,
      timeoutMs,
      formatError: (error) => this.formatError(error),
    });
  }

  /**
   * Submit a transfer archive as a replacement import. Acceptance (202) is
   * success; completion is tracked separately through the operation id.
   */
  async importDocuments(
    bytes: Uint8Array,
    signal?: AbortSignal,
    timeoutMs: number = 30000
  ): Promise<{ success: boolean; operationId?: string; error?: string }> {
    try {
      const headers = this.authHeaders();
      const response = (await this.withTimeout(
        sdk.importDocuments({
          client: this.getRawClient(),
          path: { bank_id: this.config.bankId },
          query: { on_conflict: "replace" },
          body: { file: new Blob([bytes], { type: "application/zip" }) },
          ...(headers ? { headers } : {}),
          throwOnError: true,
          responseStyle: "data",
        }),
        timeoutMs,
        signal
      )) as { operation_id?: unknown };
      const operationId =
        typeof response.operation_id === "string" ? response.operation_id : undefined;
      if (!operationId) {
        return { success: false, error: "import response did not include an operation id" };
      }
      return { success: true, operationId };
    } catch (e) {
      return { success: false, error: this.formatError(e) };
    }
  }

  /** Read one async operation's status without waiting or polling. */
  async getOperationStatus(
    operationId: string,
    signal?: AbortSignal,
    timeoutMs: number = 5000
  ): Promise<{ success: boolean; status?: string; error?: string }> {
    try {
      const headers = this.authHeaders();
      const response = (await this.withTimeout(
        sdk.getOperationStatus({
          client: this.getRawClient(),
          path: { bank_id: this.config.bankId, operation_id: operationId },
          ...(headers ? { headers } : {}),
          throwOnError: true,
          responseStyle: "data",
        }),
        timeoutMs,
        signal
      )) as { status?: unknown };
      if (typeof response.status !== "string") {
        return { success: false, error: "operation status response is missing status" };
      }
      return { success: true, status: response.status };
    } catch (e) {
      return { success: false, error: this.formatError(e) };
    }
  }

  /**
   * Retain content with timeout and optional abort signal.
   * Always uses retainBatch internally since the SDK's retain() doesn't support
   * the observation_scopes parameter.
   * TODO: Switch to SDK's retain() when it supports observation_scopes.
   */
  async retain(
    options: RetainOptions,
    signal?: AbortSignal,
    timeoutMs: number = 30000
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const item: MemoryItemInput = {
        content: options.content,
        tags: options.tags,
        metadata: options.metadata,
        document_id: options.documentId,
        update_mode: options.updateMode,
        entities: options.entities,
        // null (config default) is not valid for the SDK; convert to undefined
        observation_scopes: options.observationScopes ?? undefined,
        timestamp: options.timestamp,
        context: options.context,
      };
      await this.withTimeout(
        this.client.retainBatch(this.config.bankId, [item], {
          async: true,
        }),
        timeoutMs,
        signal
      );

      return { success: true };
    } catch (e) {
      return { success: false, error: this.formatError(e) };
    }
  }

  /**
   * Retain multiple items in batch with timeout and optional abort signal.
   */
  async retainBatch(
    items: MemoryItemInput[],
    signal?: AbortSignal,
    timeoutMs: number = 30000
  ): Promise<{ success: boolean; error?: string }> {
    try {
      await this.withTimeout(
        this.client.retainBatch(this.config.bankId, items, {
          async: true,
        }),
        timeoutMs,
        signal
      );

      return { success: true };
    } catch (e) {
      return { success: false, error: this.formatError(e) };
    }
  }

  /**
   * Recall memories with timeout and optional abort signal.
   * Defaults to the configured `recallTimeoutMs`, which is shared by
   * auto-recall and the hindsight_recall tool. Callers can still pass an
   * explicit timeoutMs to override the configured default.
   */
  async recall(
    options: RecallOptions,
    signal?: AbortSignal,
    timeoutMs: number = this.config.recallTimeoutMs
  ): Promise<{ success: boolean; response?: RecallResponse; error?: string }> {
    try {
      const result = await this.withTimeout(
        this.client.recall(this.config.bankId, options.query, {
          tags: options.tags,
          tagsMatch: options.tagsMatch,
          tagGroups: options.tagGroups,
          types: options.types,
          budget: options.budget ?? this.config.autoRecallBudget,
          maxTokens: options.maxTokens ?? this.config.maxRecallTokens ?? undefined,
          includeEntities: true,
        }),
        timeoutMs,
        signal
      );

      return { success: true, response: result };
    } catch (e) {
      return { success: false, error: this.formatError(e) };
    }
  }

  /**
   * Reflect and generate a contextual answer using the bank's identity and memories.
   */
  async reflect(
    options: ReflectOptions,
    signal?: AbortSignal,
    timeoutMs: number = 90000
  ): Promise<{ success: boolean; response?: ReflectResponse; error?: string }> {
    try {
      // Note: unlike recall, we don't fall back to autoRecallBudget (which defaults to 'mid').
      // The Hindsight SDK defaults reflect budget to 'low' since reflect is much more expensive
      // (agentic loop with up to 10 iterations of multi-tool search + LLM calls).
      // Only override when the user explicitly sets a budget.
      const result = await this.withTimeout(
        this.client.reflect(this.config.bankId, options.query, {
          tags: options.tags,
          tagsMatch: options.tagsMatch,
          budget: options.budget,
        }),
        timeoutMs,
        signal
      );

      return { success: true, response: result };
    } catch (e) {
      return { success: false, error: this.formatError(e) };
    }
  }

  /**
   * Wrap a promise with a timeout and optional abort signal.
   */
  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      // Check if already aborted
      if (signal?.aborted) {
        reject(new Error("Operation aborted"));
        return;
      }

      // Handle abort signal
      const abortHandler = () => {
        signal?.removeEventListener("abort", abortHandler);
        clearTimeout(timer);
        reject(new Error("Operation aborted"));
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abortHandler);
        reject(new Error(`Operation timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      signal?.addEventListener("abort", abortHandler);

      promise
        .then((result) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abortHandler);
          resolve(result);
        })
        .catch((error) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abortHandler);
          reject(error);
        });
    });
  }

  /**
   * Format error with details from HindsightError.
   */
  private formatError(e: unknown): string {
    if (e instanceof Error && e.message === "Operation aborted") {
      return "Operation cancelled";
    }
    if (e instanceof HindsightError) {
      // Message already includes details from validateResponse, just add status code and context
      const parts = [e.message];
      if (e.statusCode) parts.push(`(status ${e.statusCode})`);
      parts.push(`[bank=${this.config.bankId} url=${this.config.apiUrl}]`);
      return parts.join(" ");
    }
    return `${String(e)} [bank=${this.config.bankId} url=${this.config.apiUrl}]`;
  }
}
