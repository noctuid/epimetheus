/**
 * The live memory model: reference identity, structural equality, and the
 * deterministic causal order every consumer shares.
 *
 * A memory's birth identity is its local reference (`chunk_id` + `memory_id`),
 * which survives correction and transfer. Causal relations must form a DAG over
 * active memories, so the order is a global topological sort with a
 * (chunk index, local id) tie-break — never a renumbering.
 */

import type { LiveMemory, LiveMemoryRef } from "./types";

/** Stable string key for a live memory reference. */
export function liveRefKey(ref: LiveMemoryRef): string {
  return `${ref.chunk_id}\u0000${ref.memory_id}`;
}

/** Human-readable `chunk_id#memory_id` form used in diagnostics. */
export function formatLiveRef(ref: LiveMemoryRef): string {
  return `${ref.chunk_id}#${ref.memory_id}`;
}

/** Structural equality for two live memory references. */
export function liveRefsEqual(a: LiveMemoryRef, b: LiveMemoryRef): boolean {
  return a.chunk_id === b.chunk_id && a.memory_id === b.memory_id;
}

export type LiveMemoryOrderResult =
  | { ok: true; ordered: LiveMemory[] }
  | { ok: false; errors: string[] };

function priorityOf(
  memory: LiveMemory,
  chunkIndexByChunkId: ReadonlyMap<string, number>
): readonly [number, number] {
  const chunkIndex = chunkIndexByChunkId.get(memory.ref.chunk_id);
  return [chunkIndex === undefined ? Number.MAX_SAFE_INTEGER : chunkIndex, memory.ref.memory_id];
}

function priorityLess(a: readonly [number, number], b: readonly [number, number]): boolean {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

/**
 * Validate the complete active causal graph and order it deterministically.
 *
 * Every target must name a chunk in this session and an active memory, and no
 * memory may cause itself. Causally unrelated memories tie-break by source
 * chunk order then positive local id. Returns actionable errors for dangling
 * targets and cycles rather than dropping links.
 */
export function orderLiveMemories(
  memories: readonly LiveMemory[],
  chunkIndexByChunkId: ReadonlyMap<string, number>
): LiveMemoryOrderResult {
  const errors: string[] = [];
  const byKey = new Map<string, LiveMemory>();
  for (const memory of memories) {
    const key = liveRefKey(memory.ref);
    if (byKey.has(key)) {
      errors.push(`duplicate memory reference ${formatLiveRef(memory.ref)}`);
      continue;
    }
    byKey.set(key, memory);
  }
  if (errors.length > 0) return { ok: false, errors };

  const causes = new Map<string, string[]>();
  for (const memory of memories) {
    const key = liveRefKey(memory.ref);
    const targets: string[] = [];
    const seen = new Set<string>();
    for (const relation of memory.causal_relations) {
      const target = relation.target_memory_ref;
      const targetKey = liveRefKey(target);
      if (!chunkIndexByChunkId.has(target.chunk_id)) {
        errors.push(
          `${formatLiveRef(memory.ref)}: causal target chunk ${target.chunk_id} is not in this session`
        );
        continue;
      }
      if (liveRefsEqual(target, memory.ref)) {
        errors.push(`${formatLiveRef(memory.ref)}: a memory cannot cause itself`);
        continue;
      }
      if (!byKey.has(targetKey)) {
        errors.push(
          `${formatLiveRef(memory.ref)}: causal target ${formatLiveRef(target)} does not exist`
        );
        continue;
      }
      if (!seen.has(targetKey)) {
        seen.add(targetKey);
        targets.push(targetKey);
      }
    }
    causes.set(key, targets);
  }
  if (errors.length > 0) return { ok: false, errors };

  // Kahn's algorithm with a (chunk, local id) priority tie-break keeps the
  // ordering deterministic without renumbering any memory. The ready-node scan
  // below is quadratic, so profile first at large scale (sessions are expected
  // to hold hundreds of memories today, and a future infinite-session mode
  // could change that).
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [key, targets] of causes) {
    indegree.set(key, targets.length);
    for (const target of targets) {
      const list = dependents.get(target);
      if (list) list.push(key);
      else dependents.set(target, [key]);
    }
  }

  const emitted = new Set<string>();
  const ordered: LiveMemory[] = [];
  while (ordered.length < byKey.size) {
    let nextKey: string | undefined;
    for (const [key, memory] of byKey) {
      if (emitted.has(key)) continue;
      if ((indegree.get(key) ?? 0) !== 0) continue;
      if (nextKey === undefined) {
        nextKey = key;
        continue;
      }
      const current = byKey.get(nextKey);
      if (
        current &&
        priorityLess(
          priorityOf(memory, chunkIndexByChunkId),
          priorityOf(current, chunkIndexByChunkId)
        )
      ) {
        nextKey = key;
      }
    }
    if (nextKey === undefined) {
      const cycle: string[] = [];
      for (const [key, memory] of byKey) {
        if (!emitted.has(key)) cycle.push(formatLiveRef(memory.ref));
      }
      cycle.sort();
      errors.push(`causal cycle among ${cycle.join(", ")}`);
      return { ok: false, errors };
    }
    emitted.add(nextKey);
    const memory = byKey.get(nextKey);
    if (memory) ordered.push(memory);
    for (const dependent of dependents.get(nextKey) ?? []) {
      indegree.set(dependent, (indegree.get(dependent) ?? 0) - 1);
    }
  }
  return { ok: true, ordered };
}
