import { groupBy, sumBy } from "remeda";
import { READ_FAILED_REASON } from "@/lib/matcher";
import { NOT_CONNECTED } from "@/lib/messages";
import { getSettings } from "@/lib/settings";
import { getTransactionsSince } from "@/lib/ynab";
import { toYnabCharge } from "@/lib/money";
import { getAllocatedTransaction, putAllocatedTransactions } from "@/lib/db";
import { getRetailerForPayee } from "@/lib/registry";
import { getAdapter } from "@/retailers/registry";
import { verifyScrape } from "@/lib/verify-scrape";
import { distributeOrder } from "@/lib/distribution";
import { learnFromApproval, type LearnEntry } from "./approval";
import type {
  AllocatedTransaction,
  BackfillProgress,
  BackfillResult,
  BackfillRetailerProgress,
  RetailerBlockReason,
  ScrapedOrder,
  YnabCharge,
  YnabTransaction,
} from "@/lib/types";

/** Pagination cap we ask the retailer adapter to walk during backfill —
 *  higher than sync's default so we can reach orders ~12 months back. */
const BACKFILL_MAX_PAGES = 30;

export interface BackfillOptions {
  /** ISO date string YYYY-MM-DD. Inclusive lower bound on tx.date. */
  fromDate: string;
  /** When set, only scrape these retailers this run (candidate assessment still
   *  spans all retailers, so the done-card totals stay whole). Used by the
   *  "Run again" after a sign-in wall: signing into one retailer shouldn't
   *  re-walk the others. Omitted → scrape every retailer with pending orders. */
  retailers?: string[];
  signal?: AbortSignal;
  onProgress?: (event: BackfillProgress) => void;
}

/**
 * Walk approved YNAB transactions since `fromDate` and scrape their orders.
 * Each order, as it is read, is run through the same pipeline pieces sync uses
 * (`verifyScrape`, `distributeOrder`), fed into `learnFromApproval` to bootstrap
 * the embedding pool, then persisted (`putAllocatedTransactions`).
 *
 * `AllocatedTransaction` serves as the "we've processed this tx" marker —
 * shared with sync. Re-running skips anything already in that store, which
 * makes the multi-Amazon-account workflow work: charges that didn't match
 * the first Amazon login have no AllocatedTransaction row and get re-
 * attempted on the next run with a different login.
 *
 * Result counts are cumulative: `transactionsBackfilled` and `itemsLearned`
 * include both this run's new matches and the pre-existing allocations
 * already in IDB. That lets the UI keep growing numbers across multi-account
 * re-runs instead of resetting to "0 of N" each time.
 */
export async function runBackfill(options: BackfillOptions): Promise<BackfillResult> {
  const { fromDate, retailers, signal, onProgress } = options;

  const settings = await getSettings();
  if (!settings.accessToken || !settings.planId) throw new Error(NOT_CONNECTED);

  signal?.throwIfAborted();
  onProgress?.({ status: "preparing" });
  const allTxs = await getTransactionsSince(settings.planId, fromDate);

  const assessment = await assessCandidates(allTxs);
  const byRetailer = groupBy(assessment.pending, (e) => e.retailer);

  // Scoped re-run: only the retailers the caller asked for this pass. The rest
  // keep their pending orders (no allocation marker written), so a later
  // unscoped run still picks them up.
  const targeted = Object.entries(byRetailer).filter(
    ([retailerId]) => !retailers || retailers.includes(retailerId),
  );

  // Sequential per retailer — each adapter call owns a browser tab; running them
  // in parallel would open multiple tabs at once. Sync's natural bound of "one
  // retailer per sync cycle" doesn't apply here.
  const runByRetailer = new Map<string, RetailerTotals>();
  for (const [retailerId, group] of targeted) {
    signal?.throwIfAborted();
    runByRetailer.set(
      retailerId,
      await runForRetailer(retailerId, group, { planId: settings.planId, signal, onProgress }),
    );
  }
  const aggregate = sumTotals([...runByRetailer.values()]);

  const alreadyBackfilledCount = assessment.totalEligible - assessment.pending.length;
  const transactionsBackfilled = alreadyBackfilledCount + aggregate.matched;
  const itemsLearned = assessment.alreadyBackfilledItems + aggregate.itemsWritten;
  const hasUnbackfilled = transactionsBackfilled < assessment.totalEligible;

  // Per-retailer breakdown for the done card. `matched` is cumulative
  // (pre-existing allocations + this run's matches); retailers fully backfilled
  // before this run have no `runByRetailer` entry and contribute only their
  // already-allocated count.
  const byRetailerProgress: BackfillRetailerProgress[] = [...assessment.perRetailer]
    .map(([retailer, counts]) => {
      const run = runByRetailer.get(retailer);
      return {
        retailer,
        matched: counts.alreadyMatched + (run?.matched ?? 0),
        failed: run?.failed ?? 0,
        ...(run?.blocked ? { blocked: run.blocked } : {}),
        ...(run?.blockedUrl ? { blockedUrl: run.blockedUrl } : {}),
      };
    });

  // Breakdown — surface internal counters that the UI deliberately hides.
  console.info("[backfill] done", {
    totalEligible: assessment.totalEligible,
    alreadyBackfilled: alreadyBackfilledCount,
    newlyMatched: aggregate.matched,
    unmatched: aggregate.unmatched,
    failed: aggregate.failed,
  });

  return {
    transactionsBackfilled,
    itemsLearned,
    hasUnbackfilled,
    failed: aggregate.failed,
    byRetailer: byRetailerProgress,
  };
}

interface TaggedTx {
  tx: YnabTransaction;
  retailer: string;
}

/** Synchronous shape check: is this transaction in principle backfill-able?
 *  Returns the matched retailer when yes, null when not. */
function backfillEligibility(tx: YnabTransaction): { retailer: string } | null {
  if (!tx.approved) return null;
  if (tx.category_id === null) return null;
  if (tx.subtransactions.length > 0) return null;
  if (tx.amount > 0) return null; // refund / inflow
  if (tx.payee_name === null) return null;
  if (tx.transfer_account_id) return null; // e.g. paying off an "Amazon Card" account
  const mapping = getRetailerForPayee(tx.payee_name);
  if (!mapping || mapping.strategy !== "scrape") return null;
  return { retailer: mapping.retailer };
}

interface CandidateAssessment {
  /** Eligible-AND-not-yet-allocated — what we'll actually scrape this run. */
  pending: TaggedTx[];
  /** All eligible-by-shape tx in the window, allocated or not. */
  totalEligible: number;
  /** Items in AllocatedTransactions for eligible tx that were already backfilled
   *  before this run. Added to this run's items for the cumulative total. */
  alreadyBackfilledItems: number;
  /** Per-retailer already-allocated tx count (keyed by every retailer with any
   *  eligible tx), for the done card's per-retailer "learned N orders" line. */
  perRetailer: Map<string, { alreadyMatched: number }>;
}

/** Walk the YNAB tx set once: bucket each into eligible-pending,
 *  eligible-already-allocated, or ineligible. Same per-tx IDB read the old
 *  `filterCandidates` did, but it also captures the pre-existing item count
 *  so the result shape can be cumulative. */
async function assessCandidates(txs: YnabTransaction[]): Promise<CandidateAssessment> {
  type Outcome =
    | { kind: "pending"; tagged: TaggedTx }
    | { kind: "already"; retailer: string; items: number }
    | null;

  const outcomes = await Promise.all(
    txs.map(async (tx): Promise<Outcome> => {
      const eligibility = backfillEligibility(tx);
      if (!eligibility) return null;
      const existing = await getAllocatedTransaction(tx.id);
      if (existing) return { kind: "already", retailer: eligibility.retailer, items: existing.items.length };
      return { kind: "pending", tagged: { tx, retailer: eligibility.retailer } };
    }),
  );

  const eligible = outcomes.filter((o): o is Exclude<Outcome, null> => o !== null);
  const pending = eligible.flatMap((o) => (o.kind === "pending" ? [o.tagged] : []));
  const alreadyBackfilledItems = sumBy(eligible, (o) => (o.kind === "already" ? o.items : 0));

  // Every retailer with any eligible tx gets an entry (pending-only retailers
  // count 0); `alreadyMatched` is how many of its eligible tx were already
  // allocated before this run.
  const byRetailer = groupBy(eligible, (o) => (o.kind === "pending" ? o.tagged.retailer : o.retailer));
  const perRetailer = new Map(
    Object.entries(byRetailer).map(([retailer, outcomes]) => [
      retailer,
      { alreadyMatched: outcomes.filter((o) => o.kind === "already").length },
    ]),
  );

  return { pending, totalEligible: eligible.length, alreadyBackfilledItems, perRetailer };
}

interface RetailerTotals {
  matched: number;
  unmatched: number;
  failed: number;
  itemsWritten: number;
  /** The retailer hit a sign-in wall this run (its orders were unreadable). */
  blocked?: RetailerBlockReason;
  /** For a `step_up` / `bot_check` block: the page to open (see RetailerBlock.url). */
  blockedUrl?: string;
}

/** Sum the per-run counters across retailers (the `blocked`/`blockedUrl` fields
 *  are per-retailer and intentionally dropped). */
function sumTotals(totals: RetailerTotals[]): RetailerTotals {
  return totals.reduce(
    (a, r) => ({
      matched: a.matched + r.matched,
      unmatched: a.unmatched + r.unmatched,
      failed: a.failed + r.failed,
      itemsWritten: a.itemsWritten + r.itemsWritten,
    }),
    { matched: 0, unmatched: 0, failed: 0, itemsWritten: 0 },
  );
}

/**
 * What we do with one matched order:
 *  - `ok`: single-charge with a category, verified and distributed — we'll
 *    persist the AllocatedTransaction (the marker) AND learn from the items.
 *  - `ambiguous`: multi-charge order. Each charge has its own YNAB category,
 *    so attribution would require splitting items across charges via
 *    distribution; not worth the complexity for backfill. Skipped — re-runs
 *    will reattempt (cheap and accepted).
 *  - `skip`: data unusable (missing tx, missing category, verifyScrape
 *    failed, distributeOrder produced nothing). Contributes nothing; not
 *    marked, so re-runs will reattempt.
 */
type OrderOutcome =
  | { kind: "ok"; allocated: AllocatedTransaction; entries: LearnEntry[] }
  | { kind: "ambiguous"; chargeCount: number }
  | { kind: "skip" };

function processMatchedOrder(
  matchedEntry: { order: ScrapedOrder; charges: YnabCharge[] },
  txById: Map<string, YnabTransaction>,
): OrderOutcome {
  const { order, charges: orderCharges } = matchedEntry;
  if (orderCharges.length !== 1) {
    return { kind: "ambiguous", chargeCount: orderCharges.length };
  }
  const charge = orderCharges[0]!;
  const tx = txById.get(charge.ynabTransactionId);
  if (!tx || tx.category_id === null) return { kind: "skip" };

  // Run the same guards sync uses: items must reconcile to the retailer's
  // displayed subtotal, and distribution must produce a row that sums to
  // the YNAB charge.
  const verification = verifyScrape(order);
  if (!verification.ok) return { kind: "skip" };
  const distribution = distributeOrder(order, [charge]);
  if (distribution.allocated.length === 0) return { kind: "skip" };

  const allocated = distribution.allocated[0]!;
  const categoryId = tx.category_id;
  // Learn from items that landed on THIS allocated tx, not all order items.
  // For a refund whose allocation only covers a subset, the other items
  // weren't on this YNAB transaction and shouldn't be associated with its
  // category.
  const entries = allocated.items.map(
    (item): LearnEntry => ({ productId: item.productId, title: item.title, categoryId }),
  );
  return { kind: "ok", allocated, entries };
}

interface RetailerCtx {
  /** The plan this run was started against — learned rows are scoped to it. */
  planId: string;
  signal?: AbortSignal;
  onProgress?: (event: BackfillProgress) => void;
}

async function runForRetailer(
  retailerId: string,
  group: TaggedTx[],
  ctx: RetailerCtx,
): Promise<RetailerTotals> {
  const adapter = getAdapter(retailerId);
  const txById = new Map(group.map((g) => [g.tx.id, g.tx]));
  const charges = group.map((g) => toYnabCharge(g.tx));

  // Reset the indicator to THIS retailer's first phase up front, before the
  // adapter opens its tab and starts walking. Without this, the previous
  // retailer's last "Scraping order N of N" line stays on screen for the whole
  // (silent) tab-open + list-walk window.
  ctx.onProgress?.({ status: "listing", retailer: retailerId, count: 0 });

  // Tallied as each order is saved, so a throw partway keeps what came before.
  const totals: RetailerTotals = { matched: 0, unmatched: 0, failed: 0, itemsWritten: 0 };
  let chargesHandled = 0;

  /** Learn from and persist one order as soon as it's read, so a cancel (or the
   *  service worker being stopped) keeps every order up to that point. */
  async function saveOrder(matchedEntry: { order: ScrapedOrder; charges: YnabCharge[] }) {
    const outcome = processMatchedOrder(matchedEntry, txById);
    if (outcome.kind === "ok") {
      // Order matters: learn first (best-effort), then persist the allocation.
      // AllocatedTransaction is the dedup marker for re-runs — writing it
      // before learn would let a learn failure leave a tx marked "processed"
      // with nothing actually learned.
      await learnFromApproval(ctx.planId, retailerId, outcome.entries, outcome.allocated.date);
      await putAllocatedTransactions([outcome.allocated]);
      totals.matched += 1;
      totals.itemsWritten += outcome.entries.length;
    } else if (outcome.kind === "ambiguous") {
      totals.unmatched += outcome.chargeCount;
    }
    chargesHandled += matchedEntry.charges.length;
  }

  try {
    const { unmatched, blocked } = await adapter.scrapeMatchedOrders(charges, {
      maxPages: BACKFILL_MAX_PAGES,
      signal: ctx.signal,
      onOrder: saveOrder,
      // Re-emit the adapter's phase events with the retailer attached.
      onScrapeProgress: (e) =>
        ctx.onProgress?.(
          e.phase === "scraping"
            ? { status: "scraping", retailer: retailerId, index: e.index, total: e.total }
            : { status: e.phase, retailer: retailerId, count: e.count },
        ),
    });

    // The adapter checks the signal between detail-page scrapes but not
    // after the last one returns. Catch the "cancel landed during the
    // final scrape" window so the run still ends as cancelled.
    ctx.signal?.throwIfAborted();

    // A charge the adapter skipped because its page couldn't be read counts as
    // a "failed" (couldn't-be-read) rather than a genuine no-match, so the UI's
    // "run again to retry them" reflects it. Everything else stays unmatched.
    const readFailed = unmatched.filter((u) => u.reason === READ_FAILED_REASON).length;

    return {
      ...totals,
      unmatched: totals.unmatched + (unmatched.length - readFailed),
      failed: readFailed,
      blocked: blocked?.reason,
      blockedUrl: blocked?.url,
    };
  } catch (err) {
    // Re-throw abort so runBackfill stops the per-retailer loop instead of
    // recording the cancellation as a "scrape failure" for this batch.
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    console.error("[backfill] retailer", retailerId, "scrape threw:", err);
    return { ...totals, failed: group.length - chargesHandled };
  }
}
