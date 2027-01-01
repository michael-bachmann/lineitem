import { sortBy, unique } from "remeda";
import type { ProductEmbedding } from "@/lib/types";

export interface EvictionPlan {
  toDelete: readonly string[];
}

export const PER_CATEGORY_CAP = 50;

/**
 * Decide which ProductEmbedding rows to evict to keep each category at or
 * below cap after a batch of writes lands. Apply the deletes after the writes.
 *
 * For each category targeted by an incoming row, take what the category will
 * hold after the writes (an incoming row replaces the existing one with its
 * id). If that exceeds cap, evict the oldest rows by `lastSeen` until it
 * doesn't.
 *
 * Incoming rows can be evicted too: backfill learns from old orders, and those
 * must not push out anything newer. On a tie the existing row goes first.
 *
 * `lastSeen` may be a date or a full timestamp. Both are ISO, so they compare
 * as strings, with a bare date counting as the start of that day.
 *
 * Note: eviction operates on the embedding pool only. The corresponding
 * LearnedProduct cache rows are never deleted.
 */
export function planEviction(
  existing: readonly ProductEmbedding[],
  incoming: readonly ProductEmbedding[],
  cap: number,
): EvictionPlan {
  const afterWrites = [...new Map([...existing, ...incoming].map((r) => [r.id, r])).values()];
  const targetCategories = unique(incoming.map((r) => r.categoryId));

  const toDelete = targetCategories.flatMap((categoryId) => {
    const inCategory = afterWrites.filter((r) => r.categoryId === categoryId);
    const overflow = inCategory.length - cap;
    if (overflow <= 0) return [];
    return sortBy(inCategory, [(r) => r.lastSeen, "asc"])
      .slice(0, overflow)
      .map((r) => r.id);
  });

  return { toDelete };
}
