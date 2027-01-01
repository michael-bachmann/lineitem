import { NOT_CONNECTED } from "@/lib/messages";
import { getSettings } from "@/lib/settings";
import { updateTransaction } from "@/lib/ynab";
import {
  getAllocatedTransaction,
  learnedKey,
  putLearnedProduct,
  getAllProductEmbeddings,
  putProductEmbedding,
  deleteProductEmbedding,
} from "@/lib/db";
import { classifyItems } from "@/lib/classifier";
import { embedBatch } from "./embedder";
import { planEviction, PER_CATEGORY_CAP } from "./embedding-eviction";
import type {
  AllocatedTransaction,
  ApprovalItem,
  LearnedProduct,
  ProductEmbedding,
} from "@/lib/types";
import { chunk, groupBy } from "remeda";
import { mapSeries } from "@/lib/async";

/** Check whether all items share the same category. */
function isSingleCategory(items: ApprovalItem[]): boolean {
  return items.length > 0 && items.every((item) => item.categoryId === items[0]!.categoryId);
}

const MEMO_MAX = 200;
const TITLE_MAX = 40;

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + "…";
}

/** Shorten one item title to a memo-friendly length, cutting at the nearest
 *  word boundary within TITLE_MAX rather than mid-word. Amazon titles in
 *  particular run long, so this keeps memos scannable without an LLM call. */
function shortenTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length <= TITLE_MAX) return trimmed;
  const cut = trimmed.slice(0, TITLE_MAX);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut) + "…";
}

function buildMemo(titles: string[]): string {
  if (titles.length === 0) return "";
  const shortened = titles.map(shortenTitle);
  if (shortened.length <= 3) {
    return truncate(shortened.join(", "), MEMO_MAX);
  }
  const remainder = shortened.length - 3;
  const suffix = ` +${remainder} more`;
  const head = truncate(shortened.slice(0, 3).join(", "), MEMO_MAX - suffix.length);
  return head + suffix;
}

/**
 * Build YNAB subtransactions by joining the user's category choices to the
 * persisted AllocatedTransaction, then grouping items by category so that
 * each YNAB subline corresponds to one category (not one item). Amounts
 * are summed per group; memos list the items in the group.
 *
 * Callers (UI Approve button + approveBatch) gate against incomplete
 * choices, so every item is guaranteed to have a category id here.
 *
 * Per-item amounts come from item.allocatedCents — no recomputation here.
 */
export function buildSubtransactions(
  tx: AllocatedTransaction,
  choices: ApprovalItem[],
): Array<{ amount: number; category_id: string; memo: string | null }> {
  const sign = tx.isRefund ? 10 : -10; // YNAB milliunits; outflows negative
  const choiceById = new Map(choices.map((c) => [c.productId, c.categoryId]));

  const joined = tx.items.map((item) => ({
    item,
    categoryId: choiceById.get(item.productId)!,
  }));

  const byCategory = groupBy(joined, (j) => j.categoryId);

  return Object.entries(byCategory).map(([categoryId, members]) => ({
    amount: members.reduce((acc, { item }) => acc + item.allocatedCents * sign, 0),
    category_id: categoryId,
    memo: buildMemo(members.map(({ item }) => item.title)),
  }));
}

/**
 * One item being learned from an approval — its productId (joined with the
 * plan and retailer to form the storage key inside learnFromApproval), the
 * title we store for later re-embedding, and the user's category choice.
 */
export interface LearnEntry {
  productId: string;
  title: string;
  categoryId: string;
}

/** Chunk size for embedding during learn — how many items go without a vector
 *  when one embedding call fails (see safeEmbedBatch). */
const LEARN_CHUNK_SIZE = 25;

/** Embed a chunk of titles; on failure, fall back to null per entry so the
 *  LearnedProduct row is still written (just without an embedding). Failures
 *  are per-chunk so one bad batch doesn't poison the others. */
async function safeEmbedBatch(titles: string[]): Promise<(Float32Array | null)[]> {
  try {
    return await embedBatch(titles);
  } catch (err) {
    console.warn("learnFromApproval: embedBatch failed; writing rows without vectors", err);
    return titles.map(() => null);
  }
}

function buildLearnedProduct(id: string, planId: string, entry: LearnEntry): LearnedProduct {
  return { id, planId, categoryId: entry.categoryId };
}

function buildProductEmbedding(
  id: string,
  planId: string,
  entry: LearnEntry,
  embedding: Float32Array,
  lastSeen: string,
): ProductEmbedding {
  return {
    id,
    planId,
    categoryId: entry.categoryId,
    title: entry.title,
    embedding,
    lastSeen,
  };
}

/**
 * Learn from this approval — write the cache row (forever) and the embedding
 * row (capped pool, evicted on overflow). Rows are scoped to `planId`, the
 * plan the approval was made on. When embedBatch fails, the cache row still
 * gets written; the embedding is just skipped for that entry.
 *
 * `lastSeen` is when the items were bought or approved, as an ISO date or
 * timestamp: now for an approval, the transaction's date for backfill. A full
 * category keeps its most recently seen items.
 */
export async function learnFromApproval(
  planId: string,
  retailer: string,
  entries: readonly LearnEntry[],
  lastSeen: string = new Date().toISOString(),
): Promise<void> {
  if (entries.length === 0) return;

  // Each chunk completes before the next starts (the embedder is one shared
  // model).
  const embeddings = (
    await mapSeries(chunk(entries, LEARN_CHUNK_SIZE), (group) =>
      safeEmbedBatch(group.map((e) => e.title)),
    )
  ).flat();

  // Cache writes go through unconditionally for every entry.
  const learnedRows = entries.map((entry) =>
    buildLearnedProduct(learnedKey(planId, retailer, entry.productId), planId, entry),
  );

  // Embedding writes are gated on having a vector. Plan eviction against
  // this plan's existing embedding pool only.
  const existingEmbeddings = await getAllProductEmbeddings(planId);
  const seenBefore = new Map(existingEmbeddings.map((r) => [r.id, r.lastSeen]));
  const embeddingRows = entries.flatMap((entry, i): ProductEmbedding[] => {
    const vec = embeddings[i];
    if (!vec) return [];
    const id = learnedKey(planId, retailer, entry.productId);
    // Backfill can reach an older order of a product after a newer one, or
    // after a real approval. The product's date must not move back.
    const previous = seenBefore.get(id);
    const latest = previous && previous > lastSeen ? previous : lastSeen;
    return [buildProductEmbedding(id, planId, entry, vec, latest)];
  });
  const { toDelete } = planEviction(existingEmbeddings, embeddingRows, PER_CATEGORY_CAP);

  await Promise.all(learnedRows.map(putLearnedProduct));
  await Promise.all(embeddingRows.map(putProductEmbedding));
  await Promise.all(toDelete.map(deleteProductEmbedding));
}

export async function approveTransaction(
  ynabTransactionId: string,
  items: ApprovalItem[],
): Promise<{ ok: true } | { error: string }> {
  try {
    const settings = await getSettings();
    if (!settings.accessToken || !settings.planId) {
      return { error: NOT_CONNECTED };
    }

    const tx = await getAllocatedTransaction(ynabTransactionId);
    if (!tx) {
      return { error: "Transaction not found — try syncing again" };
    }

    const update = isSingleCategory(items)
      ? {
          category_id: items[0]!.categoryId,
          approved: true,
          memo: buildMemo(tx.items.map((it) => it.title)),
        }
      : { subtransactions: buildSubtransactions(tx, items), approved: true };

    await updateTransaction(settings.planId, ynabTransactionId, update);

    // Join each approved item's category choice with its title from the
    // persisted transaction. ApprovalItem only has (productId, categoryId);
    // titles live on tx.items, which is the authoritative scrape record.
    const categoryById = new Map(items.map((c) => [c.productId, c.categoryId]));
    const learnEntries: LearnEntry[] = tx.items.flatMap((it) => {
      const categoryId = categoryById.get(it.productId);
      return categoryId ? [{ productId: it.productId, title: it.title, categoryId }] : [];
    });
    await learnFromApproval(settings.planId, tx.retailer, learnEntries);

    return { ok: true };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Failed to approve transaction" };
  }
}

export async function approveBatch(
  ynabTransactionIds: string[],
): Promise<{ ok: true; approvedIds: string[]; errors: string[] }> {
  const { planId } = await getSettings();
  if (!planId) {
    return {
      ok: true,
      approvedIds: [],
      errors: ynabTransactionIds.map((id) => `${id}: ${NOT_CONNECTED}`),
    };
  }

  const approvedIds: string[] = [];
  const errors: string[] = [];

  for (const ynabTxId of ynabTransactionIds) {
    // Isolate per-transaction: an unexpected throw (e.g. an IDB read in
    // getAllocatedTransaction/classifyItems) becomes this tx's error instead of
    // rejecting the whole batch — which, since the message dispatch doesn't
    // catch APPROVE_BATCH, would leave the side panel with no response at all.
    try {
      const tx = await getAllocatedTransaction(ynabTxId);
      if (!tx) {
        errors.push(`${ynabTxId}: transaction not found`);
        continue;
      }

      const classifiedItems = await classifyItems(tx.items, tx.retailer, planId);

      // Skip if any item is uncategorized — partial approval would inflate categorized amounts
      const allCategorized = classifiedItems.every((ci) => ci.suggestedCategoryId !== null);
      if (!allCategorized) {
        errors.push(`${ynabTxId}: not all items have categories assigned`);
        continue;
      }

      const items: ApprovalItem[] = classifiedItems.map((ci) => ({
        productId: ci.productId,
        categoryId: ci.suggestedCategoryId!,
      }));

      const result = await approveTransaction(ynabTxId, items);
      if ("error" in result) {
        errors.push(`${ynabTxId}: ${result.error}`);
      } else {
        approvedIds.push(ynabTxId);
      }
    } catch (e) {
      errors.push(`${ynabTxId}: ${e instanceof Error ? e.message : "approval failed"}`);
    }
  }

  return { ok: true, approvedIds, errors };
}
