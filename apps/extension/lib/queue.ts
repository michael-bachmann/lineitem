import type { ClassifiedItem, QueueEntry } from "./types";

/** Returns true when a queue entry is fully classified (matched with all items having a category). */
export function isFullyClassified(entry: QueueEntry): boolean {
  return (
    entry.matchStatus.status === "matched" &&
    entry.matchStatus.classifiedItems.every((item) => item.suggestedCategoryId !== null)
  );
}

/** The entry the detail screen should advance to after approving `approvedId`:
 *  the next reviewable entry in the order the queue screen lists them
 *  (needs-review first, then ready-to-approve), starting after the approved
 *  entry and wrapping to the top. Null when nothing reviewable remains. */
export function nextReviewableEntry(queue: QueueEntry[], approvedId: string): QueueEntry | null {
  const matched = queue.filter((e) => e.matchStatus.status === "matched");
  const ordered = [
    ...matched.filter((e) => !isFullyClassified(e)),
    ...matched.filter((e) => isFullyClassified(e)),
  ];
  const i = ordered.findIndex((e) => e.ynabTransaction.id === approvedId);
  const after = i >= 0 ? [...ordered.slice(i + 1), ...ordered.slice(0, i)] : ordered;
  return after[0] ?? null;
}

/** The order the detail screen lists an order's items, as indices into `items`:
 *  uncategorized first, then similarity suggestions, then categories from
 *  history — whatever needs the most attention on top. Ranks by the
 *  classifier's original result rather than the user's current pick, so a card
 *  stays put when its category is chosen. The retailer's order is kept within
 *  a tier. */
export function itemDisplayOrder(items: ClassifiedItem[]): number[] {
  const rank = (item: ClassifiedItem) =>
    item.classificationSource === null ? 0 : item.classificationSource === "embedding" ? 1 : 2;
  return items.map((_, i) => i).sort((a, b) => rank(items[a]!) - rank(items[b]!));
}

/** Presentational status vocabulary used by the queue/detail UI (`statusInfo`). */
export type QueueDisplayStatus =
  | "classified"
  | "partial"
  | "nomatch"
  | "auth"
  | "error";

/** Map a queue entry's domain match-status (+ categorization completeness) onto
 *  the presentational status the UI renders. `needs` = items still uncategorized. */
export function entryStatus(entry: QueueEntry): { status: QueueDisplayStatus; needs: number } {
  const m = entry.matchStatus;
  switch (m.status) {
    case "no_match":
      return { status: "nomatch", needs: 0 };
    case "auth_required":
      return { status: "auth", needs: 0 };
    case "error":
      return { status: "error", needs: 0 };
    case "matched": {
      const needs = m.classifiedItems.filter((i) => i.suggestedCategoryId === null).length;
      return needs === 0 ? { status: "classified", needs: 0 } : { status: "partial", needs };
    }
  }
}
