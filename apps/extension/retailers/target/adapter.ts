// apps/extension/retailers/target/adapter.ts
import type {
  RetailerAdapter, PayeeMapping, ScrapedOrder, ScrapeProgress, YnabCharge,
} from "@/lib/types";
import {
  matchByAmountAndDate, cutoffDateFor, NO_MATCH_REASON, READ_FAILED_REASON, THREE_DAYS_MS,
} from "@/lib/matcher";
import { openRetailerTab, closeRetailerTab, awaitPageResult, clearBufferedPageResult } from "@/background/tabs";
import { dlog } from "@/lib/debug";
import { jitteredDelay } from "@/lib/async";
import {
  ordersUrl, orderInvoicesUrl, invoiceDetailUrl, orderDetailUrl, storeOrderDetailUrl,
} from "@/retailers/target/selectors";
import {
  buildPurchaseOrder, buildRefundOrder, toInvoiceDetail, toMixedPurchaseDetail, toReturnSectionDetail,
  cardPaymentCandidates, type TargetCandidate,
} from "@/retailers/target/builders";
import type {
  RawTargetOrder, RawTargetInvoice, RawTargetInvoiceDetail, RawTargetStoreOrder, RawTargetStoreDetail,
} from "@/retailers/target/scraper";
import type { TargetPageResult } from "@/retailers/target/page";

const PAYEES: PayeeMapping[] = [
  { pattern: /target|tgt\b/i, retailer: "target", strategy: "scrape" },
];

const DEFAULT_MAX_PAGES = 10;

// Pacing: the walk pauses before each step that makes Target load something (a
// page navigation, a Load more, the in-store tab switch), so pages are read at
// a browsing pace instead of back-to-back, with jitter so the steps don't land
// on a fixed beat. A walk can be dozens of pages — no need to slam Target with
// them. Each step waits PACE_MS plus up to PACE_JITTER_MS.
const PACE_MS = 1_000;
const PACE_JITTER_MS = 1_500;

const DAY_MS = 24 * 60 * 60 * 1000;
// An order's card charge posts on/after it was placed. Allow a charge from a
// few days before (date-parse slop / auth-vs-placed timing) to well after
// (backordered/late shipments are billed when they ship).
const PREFILTER_BEFORE_MS = 7 * DAY_MS;
const PREFILTER_AFTER_MS = 45 * DAY_MS;

// A refund has no list row of its own: it hangs off the order or receipt it
// was returned from, which can be as old as Target's return window (90 days,
// 120 with a Target Circle Card). The list walk reaches this far back from a
// refund so that original is among the orders collected.
const REFUND_LOOKBACK_DAYS = 120;

// A mixed in-store receipt's return section has no independently displayed
// total (only item prices — see RawTargetStoreDetail). A real refund charge
// must cover at least the pre-tax item value; this caps how much tax it can
// plausibly add on top (well above any real US sales tax rate) so an
// unrelated charge that happens to be near in date and above the item value
// doesn't get treated as a match. Uniqueness among remaining charges (not
// this bound) is the actual safety net — same "ambiguous → don't guess" rule
// used everywhere else in this file.
const RETURN_SECTION_MAX_TAX_RATE = 0.25;

/** A wall hit mid-walk that only the user can clear. Retrying or moving on to
 *  the next page can't get past it, so it bails the entire walk — propagated
 *  past local catches via `instanceof` — and the adapter converts it into a
 *  single block of `reason`. */
export class WalkBlocked extends Error {
  /** `url` is the page that showed the wall — surfaced as the block's `url` so
   *  "Open Target" lands back on it. */
  constructor(readonly reason: "step_up" | "bot_check", readonly url?: string) {
    super(`${reason}_required`);
    this.name = "WalkBlocked";
  }
}

/** Thrown when a gated page (orders list mid-walk, invoices, invoice detail, or
 *  order detail) redirected to Target's step-up sign-in — surfaced to the content
 *  script as a `login` page result. One step-up elevates the whole session, and
 *  its `url` lands "Open Target" on the re-auth prompt rather than the soft-tier
 *  orders list. */
export class StepUpRequired extends WalkBlocked {
  constructor(url?: string) {
    super("step_up", url);
    this.name = "StepUpRequired";
  }
}

/** Thrown when a page showed Target's "Press & hold" bot check — surfaced to the
 *  content script as a `bot-check` page result. Navigating on would take the
 *  check off screen before the user can complete it, and every further page
 *  would only be checked again. */
export class BotCheckRequired extends WalkBlocked {
  constructor(url?: string) {
    super("bot_check", url);
    this.name = "BotCheckRequired";
  }
}

/**
 * Where the list walk stops. `purchase` is far enough when every charge is a
 * purchase, which posts within days of its order; `walk` also reaches back the
 * return window from the earliest refund.
 */
function walkCutoffsFor(charges: YnabCharge[]): { purchase: string; walk: string } {
  const purchase = cutoffDateFor(charges);
  const refunds = charges.filter((c) => c.isRefund);
  if (refunds.length === 0) return { purchase, walk: purchase };
  const refund = cutoffDateFor(refunds, REFUND_LOOKBACK_DAYS);
  return { purchase, walk: refund < purchase ? refund : purchase };
}

/**
 * Whether an order could plausibly contain one of the still-unmatched charges,
 * used to decide if it's worth opening the order's invoices page. A single
 * invoice/charge can't exceed the order total. A *purchase* posts within a
 * generous window of the placed date; a *refund* posts whenever a return is
 * processed — arbitrarily long after — so refunds are not upper-bounded on
 * date. Conservative otherwise (unparsed date or total → don't filter out).
 */
export function orderMightMatch(order: RawTargetOrder, charges: YnabCharge[]): boolean {
  const orderTime = order.date ? new Date(order.date).getTime() : null;
  return charges.some((c) => {
    if (order.orderTotalCents !== null && c.amountCents > order.orderTotalCents) return false;
    if (orderTime === null) return true;
    const delta = new Date(c.date).getTime() - orderTime;
    if (delta < -PREFILTER_BEFORE_MS) return false;
    return c.isRefund || delta <= PREFILTER_AFTER_MS;
  });
}

/**
 * Whether an invoice is worth opening in Phase 3 to check its card payment
 * lines. The card-billed portion can't exceed the invoice total, and the
 * invoice date sits within the match window of the charge. Same isRefund sign.
 */
export function invoiceMightSplitMatch(inv: RawTargetInvoice, charges: YnabCharge[]): boolean {
  const invTime = new Date(inv.date).getTime();
  return charges.some(
    (c) =>
      c.isRefund === inv.isRefund &&
      c.amountCents <= inv.amountCents &&
      Math.abs(new Date(c.date).getTime() - invTime) <= THREE_DAYS_MS,
  );
}

/**
 * Pure Phase 5 pairing: assign each charge to the ONE in-store receipt whose
 * list-card total and date match exactly (ambiguity fails closed inside
 * matchByAmountAndDate; a receipt is consumed by its first pairing). Pairs
 * need no page reads — a paired receipt's detail is opened later only to
 * BUILD its order.
 */
export function pairChargesToStoreReceipts(
  charges: YnabCharge[],
  receipts: RawTargetStoreOrder[],
): { byReceipt: Map<string, YnabCharge>; unpaired: YnabCharge[] } {
  const byReceipt = new Map<string, YnabCharge>();
  const unpaired: YnabCharge[] = [];
  for (const charge of charges) {
    const cand = receipts
      .filter((r) => r.totalCents !== null && r.isRefund === charge.isRefund && !byReceipt.has(r.receiptId))
      .map((r) => ({ receiptId: r.receiptId, amountCents: r.totalCents!, date: r.date }));
    const hit = matchByAmountAndDate(charge.amountCents, charge.date, cand);
    if (hit) byReceipt.set(hit.receiptId, charge);
    else unpaired.push(charge);
  }
  return { byReceipt, unpaired };
}

/**
 * Pre-filter: could this receipt's detail page tender-match a remaining
 * PURCHASE charge? A card tender line is strictly below the displayed total
 * (a post-total adjustment like a reusable-bag discount, or a partial
 * gift-card tender) — an equal amount is the exact list-total pairing's to
 * claim, so equality is deliberately excluded here.
 */
export function storeReceiptMightTenderMatch(
  receipt: RawTargetStoreOrder,
  charges: YnabCharge[],
): boolean {
  if (receipt.isRefund || receipt.totalCents === null) return false;
  const receiptTime = new Date(receipt.date).getTime();
  return charges.some(
    (c) =>
      !c.isRefund
      && c.amountCents < receipt.totalCents!
      && Math.abs(new Date(c.date).getTime() - receiptTime) <= THREE_DAYS_MS,
  );
}

/**
 * Pre-filter: could this receipt's return section cover a remaining REFUND
 * charge? A refund can't exceed the receipt's own total, and — like
 * orderMightMatch's refund rule — can't post before the receipt's own
 * (purchase) date, though it may post arbitrarily long after. The date bound
 * is what actually prunes a busy account down from "every receipt at or
 * above the amount" to a plausible few.
 */
export function storeReceiptMightCoverReturn(
  receipt: RawTargetStoreOrder,
  charges: YnabCharge[],
): boolean {
  const receiptTime = new Date(receipt.date).getTime();
  return charges.some(
    (c) =>
      c.isRefund
      && c.amountCents <= (receipt.totalCents ?? Infinity)
      && new Date(c.date).getTime() - receiptTime >= -PREFILTER_BEFORE_MS,
  );
}

/**
 * Pure Phase 5 per-receipt matcher: everything one opened receipt resolves,
 * given the charge its list total was paired to (if any) and the charges
 * still unmatched. Three disjoint claims, each failing closed:
 *
 * - `listCharge` build: the list card always says "Purchased" (even for a
 *   receipt whose items were ALL later returned), so `listCharge` is a
 *   purchase charge in every case seen live — `buildRefundOrder` only covers
 *   the (unobserved) theoretical standalone refund-only list entry. A
 *   purchase charge's order must reconcile against EVERY item on the receipt
 *   regardless of section count: Target's per-section headings ("Purchased" /
 *   "Return complete") describe an item's CURRENT status, not what was
 *   originally billed, and toMixedPurchaseDetail generalizes over 1- and
 *   2-section receipts either way.
 * - Card tender match (unpaired purchase receipts only): a purchase charge
 *   billed BELOW the displayed total (post-total reusable-bag discount —
 *   confirmed live: $82.28 receipt, $82.23 charged — or partial gift-card
 *   tender) matches a card tender line instead, mirroring Phase 3's split
 *   handling online.
 * - Return-section refund: the later, separate return half of a mixed
 *   receipt (its purchase side may not even be in this batch — e.g. already
 *   approved in an earlier sync). There's no displayed total for just the
 *   return section, so the refund charge must be the ONE candidate within a
 *   generous plausible-tax bound of the section's item subtotal; zero or
 *   multiple candidates fails closed. Skipped when the receipt itself was
 *   consumed as a pure refund, so one return can't pay out twice.
 */
export function matchStoreReceiptDetail(
  receipt: RawTargetStoreOrder,
  detail: RawTargetStoreDetail,
  imageMap: Record<string, string>,
  listCharge: YnabCharge | undefined,
  remaining: YnabCharge[],
): {
  matches: { order: ScrapedOrder; charges: YnabCharge[] }[];
  failure: { charge: YnabCharge; reason: string } | null;
} {
  if (detail.sections.length === 0 || detail.sections.some((s) => s.items.length === 0)) {
    return {
      matches: [],
      failure: listCharge
        ? { charge: listCharge, reason: "Target in-store purchase had no parseable items" }
        : null,
    };
  }

  const orderId = `instore-${receipt.receiptId}`;
  const matches: { order: ScrapedOrder; charges: YnabCharge[] }[] = [];

  if (listCharge) {
    matches.push({
      order: listCharge.isRefund
        ? buildRefundOrder(orderId, toInvoiceDetail(detail), listCharge, imageMap)
        : buildPurchaseOrder(orderId, toMixedPurchaseDetail(detail), imageMap),
      charges: [listCharge],
    });
  } else if (!receipt.isRefund) {
    const tender = detail.paymentLines
      .filter((p) => !p.isGiftCard && p.amountCents > 0)
      .map((p) => ({ date: receipt.date, amountCents: p.amountCents }));
    const hit = remaining.find(
      (c) => !c.isRefund && matchByAmountAndDate(c.amountCents, c.date, tender) !== null,
    );
    if (hit) {
      matches.push({
        order: buildPurchaseOrder(orderId, toMixedPurchaseDetail(detail), imageMap),
        charges: [hit],
      });
    }
  }

  const returnSection = detail.sections.find((s) => s.isRefund);
  if (listCharge?.isRefund !== true && returnSection && returnSection.items.length > 0) {
    const sectionTime = new Date(returnSection.date).getTime();
    const candidates = remaining.filter(
      (c) =>
        c.isRefund
        && c.amountCents >= returnSection.itemSubtotalCents
        && c.amountCents <= returnSection.itemSubtotalCents * (1 + RETURN_SECTION_MAX_TAX_RATE)
        && Math.abs(new Date(c.date).getTime() - sectionTime) <= THREE_DAYS_MS,
    );
    if (candidates.length === 1) {
      const refundCharge = candidates[0]!;
      matches.push({
        order: buildRefundOrder(orderId, toReturnSectionDetail(returnSection, refundCharge), refundCharge, imageMap),
        charges: [refundCharge],
      });
    }
  }

  return { matches, failure: null };
}

export const targetAdapter: RetailerAdapter = {
  id: "target",
  payees: PAYEES,
  startUrl: ordersUrl(),

  async scrapeMatchedOrders(charges, options) {
    const maxPages = options?.maxPages ?? DEFAULT_MAX_PAGES;
    const signal = options?.signal;
    const onScrapeProgress = options?.onScrapeProgress;

    const tabResult = await openRetailerTab(ordersUrl());
    if (!tabResult) {
      return {
        matched: [],
        unmatched: charges.map((c) => ({ charge: c, reason: "Failed to open Target tab" })),
      };
    }
    const { tabId, weOpenedTab } = tabResult;

    // Hoisted so the step-up catch can return whatever was assembled before the
    // walk hit a sign-in wall (partial results survive).
    const matched: { order: ScrapedOrder; charges: YnabCharge[] }[] = [];

    try {
      // First read: the orders list. A `login` (or a list that never described)
      // means we can't read anything — surface a sign-in wall.
      clearBufferedPageResult(tabId);
      describe(tabId);
      const first = await awaitOrders(tabId, null);
      if (first?.pageKind === "bot-check") throw new BotCheckRequired(ordersUrl());
      if (!first || first.pageKind !== "orders") {
        // login, or the list never described in time — nothing is readable.
        return { matched: [], unmatched: [], blocked: { reason: "signed_out", charges } };
      }

      // Phase 1: walk the orders list (paginate Load more) until past cutoff.
      const { orders, refundOnlyFrom } = await collectOrders(
        tabId, first, charges, maxPages, signal, onScrapeProgress,
      );
      console.info(`[target] phase 1: ${orders.length} orders in the window`);

      // Phase 2: for orders that could contain a still-unmatched charge, read the
      // invoices list and match charges to invoice TOTALS (single-card invoices).
      // The invoice-list cache lets Phase 3 reuse it without re-fetching.
      //
      // This walk state is foundational, not a cleanup target: the phases form a
      // stateful page walk over a tab. `remaining` shrinks as charges match (and
      // gates whether later phases even open a page), `consumedInvoices` prevents
      // re-matching an invoice across phases, and the cache avoids re-fetching —
      // all carried across sequential, side-effecting navigations.
      let remaining = [...charges];
      const matchedInvoices: MatchedInvoice[] = [];
      const consumedInvoices = new Set<string>(); // `${orderId}/${invoiceId}`
      const invoiceListCache = new Map<string, RawTargetInvoice[]>(); // orderId → invoices

      for (const [i, order] of orders.entries()) {
        if (remaining.length === 0) break;
        signal?.throwIfAborted();
        // Orders loaded only to reach a refund's original are opened for
        // refunds alone — otherwise an in-store purchase still unmatched here
        // would open every one of them placed in the 45 days before it.
        const openFor = i < refundOnlyFrom ? remaining : remaining.filter((c) => c.isRefund);
        if (!orderMightMatch(order, openFor)) continue;

        let invoices: RawTargetInvoice[];
        try {
          invoices = await readWithRetry(`invoices ${order.orderId}`, () =>
            readInvoices(tabId, order.orderId));
        } catch (err) {
          if (err instanceof WalkBlocked) throw err;
          // Couldn't read this order's invoices — skip it; its charges stay
          // unmatched and a re-run will reattempt.
          console.warn(`[target] skipping order ${order.orderId}: invoices unreadable`, err);
          continue;
        }
        invoiceListCache.set(order.orderId, invoices);

        const stillRemaining: YnabCharge[] = [];
        for (const charge of remaining) {
          const cand = invoices.filter(
            (inv) => inv.isRefund === charge.isRefund
              && !consumedInvoices.has(`${order.orderId}/${inv.invoiceId}`),
          );
          const hit = matchByAmountAndDate(charge.amountCents, charge.date, cand);
          if (hit) {
            consumedInvoices.add(`${order.orderId}/${hit.invoiceId}`);
            matchedInvoices.push({ orderId: order.orderId, invoiceId: hit.invoiceId, charge });
          } else {
            stillRemaining.push(charge);
          }
        }
        remaining = stillRemaining;
        // Liveness during the (long, per-order) invoice walk: charges matched
        // to an invoice so far. These become the detail-scrape total.
        onScrapeProgress?.({ phase: "matching", count: matchedInvoices.length });
      }

      // Phase 3: a still-unmatched charge may be a payment split (invoice total
      // != card-billed amount). Re-check the cached invoices, but only open the
      // detail page for invoices that could actually contain a remaining charge
      // (total >= charge, date in window) — otherwise this fans out to every
      // invoice of every order whenever an in-store charge stays unmatched.
      if (remaining.length > 0) {
        for (const [orderId, invoices] of invoiceListCache) {
          if (remaining.length === 0) break;
          signal?.throwIfAborted();

          for (const inv of invoices) {
            if (remaining.length === 0) break;
            if (consumedInvoices.has(`${orderId}/${inv.invoiceId}`)) continue;
            if (!invoiceMightSplitMatch(inv, remaining)) continue;

            let detail: RawTargetInvoiceDetail;
            try {
              detail = await readWithRetry(`invoice detail ${orderId}/${inv.invoiceId}`, () =>
                readInvoiceDetail(tabId, orderId, inv.invoiceId));
            } catch (err) {
              if (err instanceof WalkBlocked) throw err;
              // Couldn't read this invoice's detail — skip it; the charge stays
              // unmatched and a re-run will reattempt.
              console.warn(`[target] skipping invoice ${orderId}/${inv.invoiceId}: detail unreadable`, err);
              continue;
            }
            const candidates: TargetCandidate[] = cardPaymentCandidates(orderId, inv.invoiceId, inv.date, detail);

            const stillRemaining: YnabCharge[] = [];
            for (const charge of remaining) {
              const cand = candidates.filter((c) => c.isRefund === charge.isRefund);
              const hit = matchByAmountAndDate(charge.amountCents, charge.date, cand);
              if (hit) {
                consumedInvoices.add(`${orderId}/${hit.invoiceId}`);
                matchedInvoices.push({ orderId, invoiceId: hit.invoiceId, charge, detail });
              } else {
                stillRemaining.push(charge);
              }
            }
            remaining = stillRemaining;
            onScrapeProgress?.({ phase: "matching", count: matchedInvoices.length });
          }
        }
      }

      // Phase 4: assemble one ScrapedOrder per matched invoice.
      const detailFailures: { charge: YnabCharge; reason: string }[] = [];
      const imageCache = new Map<string, Record<string, string>>();

      for (let i = 0; i < matchedInvoices.length; i++) {
        signal?.throwIfAborted();
        onScrapeProgress?.({ phase: "scraping", index: i + 1, total: matchedInvoices.length });
        const mi = matchedInvoices[i]!;

        let detail: RawTargetInvoiceDetail;
        try {
          detail = mi.detail
            ?? (await readWithRetry(`detail ${mi.orderId}/${mi.invoiceId}`, () =>
              readInvoiceDetail(tabId, mi.orderId, mi.invoiceId)));
        } catch (err) {
          if (err instanceof WalkBlocked) throw err;
          // This charge matched an invoice but its detail page couldn't be read —
          // surface it as a read failure (counts toward "couldn't be read") so a
          // re-run reattempts it, rather than tanking the whole scrape.
          console.warn(`[target] couldn't read detail for ${mi.orderId}/${mi.invoiceId}`, err);
          detailFailures.push({ charge: mi.charge, reason: READ_FAILED_REASON });
          continue;
        }
        if (detail.items.length === 0) {
          detailFailures.push({ charge: mi.charge, reason: "Target invoice had no parseable items" });
          continue;
        }

        let imageMap = imageCache.get(mi.orderId);
        if (!imageMap) {
          try {
            imageMap = await readWithRetry(`images ${mi.orderId}`, () =>
              readOrderImages(tabId, mi.orderId));
          } catch (err) {
            if (err instanceof WalkBlocked) throw err;
            console.warn(`[target] couldn't read order images for ${mi.orderId}`, err);
            detailFailures.push({ charge: mi.charge, reason: READ_FAILED_REASON });
            continue;
          }
          imageCache.set(mi.orderId, imageMap);
        }

        const order = detail.isRefund
          ? buildRefundOrder(mi.orderId, detail, mi.charge, imageMap)
          : buildPurchaseOrder(mi.orderId, detail, imageMap);
        matched.push({ order, charges: [mi.charge] });
      }

      // Phase 5: a charge still unmatched may be an in-store purchase — a
      // separate tab on the same /orders page the walk above never reads. An
      // in-store receipt is one register transaction, so it's matched directly
      // by its list-card total/date (no invoice indirection), then its one
      // detail page gives items, totals, AND payment tender together.
      const storeDetailFailures: { charge: YnabCharge; reason: string }[] = [];
      if (remaining.length > 0) {
        // Phase 4 leaves the tab wherever its last invoice-detail/order-detail
        // read landed — the in-store tab only exists as client-side state on
        // /orders itself, so get back there (and let the fresh load's own
        // auto-describe land) before switching tabs.
        await navigate(tabId, ordersUrl());
        const backOnOrders = await awaitOrders(tabId, null);
        dlog("target", "phase 5 back on orders:", backOnOrders?.pageKind ?? "timeout");
        throwIfWall(backOnOrders, ordersUrl());

        await describeStoreOrders(tabId);
        const firstStore = await awaitStoreOrders(tabId, null);
        throwIfWall(firstStore, ordersUrl());

        if (firstStore && firstStore.pageKind === "store-orders") {
          const storeOrders = await collectStoreOrders(
            tabId, firstStore, remaining, maxPages, signal, onScrapeProgress,
          );
          console.info(`[target] phase 5: ${storeOrders.length} in-store purchases in the window`);
          dlog("target", "phase 5 remaining charges", remaining.map(
            (c) => ({ amountCents: c.amountCents, date: c.date, isRefund: c.isRefund })));
          dlog("target", "phase 5 receipts", storeOrders.map(
            (o) => ({ receiptId: o.receiptId, totalCents: o.totalCents, date: o.date, isRefund: o.isRefund })));

          const { byReceipt, unpaired } = pairChargesToStoreReceipts(remaining, storeOrders);
          remaining = unpaired;
          onScrapeProgress?.({ phase: "matching", count: matchedInvoices.length + byReceipt.size });

          // One effectful pass: open each receipt's detail at most once —
          // when its list total was paired to a charge (the page is needed to
          // build the order) or a pre-filter says the page could still
          // resolve something — then let matchStoreReceiptDetail decide,
          // purely, everything that page yields.
          let built = 0;
          for (const storeOrder of storeOrders) {
            signal?.throwIfAborted();
            const listCharge = byReceipt.get(storeOrder.receiptId);
            if (
              !listCharge
              && !storeReceiptMightTenderMatch(storeOrder, remaining)
              && !storeReceiptMightCoverReturn(storeOrder, remaining)
            ) continue;
            if (listCharge) {
              built += 1;
              onScrapeProgress?.({
                phase: "scraping",
                index: matchedInvoices.length + built,
                total: matchedInvoices.length + byReceipt.size,
              });
            }

            let read: { detail: RawTargetStoreDetail; imageMap: Record<string, string> };
            try {
              read = await readWithRetry(`store purchase ${storeOrder.receiptId}`, () =>
                readStorePurchaseDetail(tabId, storeOrder.receiptId));
            } catch (err) {
              if (err instanceof WalkBlocked) throw err;
              console.warn(`[target] couldn't read in-store receipt ${storeOrder.receiptId}`, err);
              if (listCharge) storeDetailFailures.push({ charge: listCharge, reason: READ_FAILED_REASON });
              continue;
            }

            const { matches, failure } = matchStoreReceiptDetail(
              storeOrder, read.detail, read.imageMap, listCharge, remaining,
            );
            dlog("target", `phase 5 receipt ${storeOrder.receiptId}:`, {
              tenderCents: read.detail.paymentLines.map((p) => p.amountCents),
              matches: matches.length,
            });
            if (failure) storeDetailFailures.push(failure);
            if (matches.length > 0) {
              matched.push(...matches);
              const consumed = new Set(matches.flatMap((m) => m.charges));
              remaining = remaining.filter((c) => !consumed.has(c));
              onScrapeProgress?.({ phase: "matching", count: matched.length });
            }
          }
        } else {
          // The predicate only resolves on store-orders or a wall, so reaching
          // here means the in-store list was never described before the timeout.
          console.warn("[target] phase 5 skipped: in-store list never described (timeout)");
        }
      }

      const unmatched = [
        ...remaining.map((c) => ({ charge: c, reason: NO_MATCH_REASON })),
        ...detailFailures,
        ...storeDetailFailures,
      ];
      console.info(`[target] done: ${matched.length} matched, ${detailFailures.length + storeDetailFailures.length} read-failed of ${matchedInvoices.length} matched invoices`);
      return { matched, unmatched };
    } catch (err) {
      if (err instanceof WalkBlocked) {
        // The walk hit Target's step-up sign-in or its bot check. Keep whatever
        // we assembled before the wall; everything not yet matched becomes one
        // block. Clearing either wall clears it for the session, so a re-sync
        // afterwards reads the rest (genuinely unmatchable charges then fall to
        // no_match).
        const done = new Set(matched.flatMap((m) => m.charges.map((c) => c.ynabTransactionId)));
        const blockedCharges = charges.filter((c) => !done.has(c.ynabTransactionId));
        return {
          matched,
          unmatched: [],
          blocked: {
            reason: err.reason,
            charges: blockedCharges,
            ...(err.url ? { url: err.url } : {}),
          },
        };
      }
      throw err;
    } finally {
      void closeRetailerTab(tabId, weOpenedTab);
    }
  },
};

interface MatchedInvoice {
  orderId: string;
  invoiceId: string;
  charge: YnabCharge;
  detail?: RawTargetInvoiceDetail; // present when matched in Phase 3
}

// ----------------------------------------------------------------------------
// Internal: page reads (navigate → await the page's result)
// ----------------------------------------------------------------------------

/**
 * Run one page read, retrying it once on failure. A failed/hung load usually
 * recovers on a fresh navigation, so one cheap retry absorbs transient blips. A
 * step-up or bot check won't clear on retry (the whole session is gated), so it
 * propagates.
 * (Cancellation is handled by the loop-level `signal.throwIfAborted()` calls.)
 */
export async function readWithRetry<T>(label: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof WalkBlocked) throw err;
    console.warn(`[target] ${label} failed; retrying once`, err);
    return await read();
  }
}

/** A page result that ends the walk until the user acts (see WalkBlocked). */
function isWall(r: TargetPageResult): boolean {
  return r.pageKind === "login" || r.pageKind === "bot-check";
}

/** Bail the walk if `r` is a wall; `url` is the page that showed it. */
function throwIfWall(r: TargetPageResult | null, url: string): void {
  if (r?.pageKind === "login") throw new StepUpRequired(url);
  if (r?.pageKind === "bot-check") throw new BotCheckRequired(url);
}

async function readInvoices(tabId: number, orderId: string): Promise<RawTargetInvoice[]> {
  const url = orderInvoicesUrl(orderId);
  await navigate(tabId, url);
  const r = await awaitPageResult<TargetPageResult>(
    tabId,
    (x) => isWall(x) || (x.pageKind === "invoices" && x.orderId === orderId),
  );
  throwIfWall(r, url);
  if (r.pageKind !== "invoices") throw new Error(`Target invoices ${orderId}: got ${r.pageKind}`);
  return r.invoices;
}

async function readInvoiceDetail(
  tabId: number, orderId: string, invoiceId: string,
): Promise<RawTargetInvoiceDetail> {
  const url = invoiceDetailUrl(orderId, invoiceId);
  await navigate(tabId, url);
  const r = await awaitPageResult<TargetPageResult>(
    tabId,
    (x) =>
      isWall(x) ||
      (x.pageKind === "invoice-detail" && x.orderId === orderId && x.invoiceId === invoiceId),
  );
  throwIfWall(r, url);
  if (r.pageKind !== "invoice-detail") throw new Error(`Target invoice detail ${orderId}/${invoiceId}: got ${r.pageKind}`);
  return r.detail;
}

async function readOrderImages(tabId: number, orderId: string): Promise<Record<string, string>> {
  const url = orderDetailUrl(orderId);
  await navigate(tabId, url);
  const r = await awaitPageResult<TargetPageResult>(
    tabId,
    (x) => isWall(x) || (x.pageKind === "order-images" && x.orderId === orderId),
  );
  throwIfWall(r, url);
  if (r.pageKind !== "order-images") throw new Error(`Target order images ${orderId}: got ${r.pageKind}`);
  return r.imageMap;
}

async function readStorePurchaseDetail(
  tabId: number, receiptId: string,
): Promise<{ detail: RawTargetStoreDetail; imageMap: Record<string, string> }> {
  const url = storeOrderDetailUrl(receiptId);
  await navigate(tabId, url);
  const r = await awaitPageResult<TargetPageResult>(
    tabId,
    (x) => isWall(x) || (x.pageKind === "store-purchase-detail" && x.receiptId === receiptId),
  );
  throwIfWall(r, url);
  if (r.pageKind !== "store-purchase-detail") throw new Error(`Target store purchase ${receiptId}: got ${r.pageKind}`);
  return { detail: r.detail, imageMap: r.imageMap };
}

// ----------------------------------------------------------------------------
// Internal: orders-list pagination (Load more, in-page)
// ----------------------------------------------------------------------------

async function collectOrders(
  tabId: number,
  first: TargetPageResult & { pageKind: "orders" },
  charges: YnabCharge[],
  maxPages: number,
  signal?: AbortSignal,
  onProgress?: (event: ScrapeProgress) => void,
): Promise<{ orders: RawTargetOrder[]; refundOnlyFrom: number }> {
  const { purchase: purchaseCutoff, walk: cutoff } = walkCutoffsFor(charges);
  let result: TargetPageResult | null = first;
  let orders: RawTargetOrder[] = first.orders;
  // Index of the first order loaded only because a refund kept the walk going
  // past where purchases alone would have stopped it.
  let refundOnlyFrom: number | null = null;

  for (let page = 0; page < maxPages; page++) {
    signal?.throwIfAborted();
    if (!result) {
      // Load more fired but no larger list arrived in time — the most likely
      // cause of under-collecting. Logged so one run says why.
      console.warn(`[target] phase 1 stop: Load more produced no new orders (timeout) at ${orders.length}`);
      break;
    }
    if (result.pageKind !== "orders") break;
    orders = result.orders; // Load more appends, so each result is the cumulative list

    // Liveness during the list walk: orders collected so far (no denominator —
    // we stop on date cutoff, not a known count).
    onProgress?.({ phase: "listing", count: orders.length });

    // Seed with the max sentinel (not orders[0].date): Target returns "" for an
    // unparseable date, which sorts before every real date — seeding with it
    // would make `oldest` empty and halt pagination after the first page.
    const oldest = orders.reduce(
      (min, o) => (o.date && o.date < min ? o.date : min),
      "9999-12-31",
    );
    if (oldest < purchaseCutoff) refundOnlyFrom ??= orders.length;
    if (oldest < cutoff) {
      console.info(`[target] phase 1 stop: reached date cutoff at ${orders.length} orders`);
      break;
    }
    if (!result.hasMore) {
      console.info(`[target] phase 1 stop: no Load-more button at ${orders.length} orders`);
      break;
    }
    // This was the last page the cap lets us read — loading another would be
    // a wasted request (and a wasted chance to hit a wall).
    if (page === maxPages - 1) {
      console.info(`[target] phase 1 stop: page cap (${maxPages}) at ${orders.length} orders`);
      break;
    }

    const prevFingerprint = result.fingerprint;
    console.info(`[target] Load more (have ${orders.length})`);
    await loadMore(tabId);
    result = await awaitOrders(tabId, prevFingerprint);
    // A wall here means a step-up or bot check fired mid-pagination — bail the
    // walk so the caller surfaces a single block (keeping any partial matches).
    throwIfWall(result, ordersUrl());
  }

  return { orders, refundOnlyFrom: refundOnlyFrom ?? orders.length };
}

/** Await the next orders list (or a wall). `prevFingerprint` ignores a
 *  re-render of the same list so only a real Load-more growth resolves; pass null
 *  for the first read. Null on timeout — the caller keeps what it has. */
async function awaitOrders(
  tabId: number,
  prevFingerprint: string | null,
): Promise<TargetPageResult | null> {
  try {
    return await awaitPageResult<TargetPageResult>(
      tabId,
      (r) =>
        isWall(r) ||
        (r.pageKind === "orders" && (prevFingerprint === null || r.fingerprint !== prevFingerprint)),
    );
  } catch {
    return null;
  }
}

/** Walk the in-store tab's list (Load more) until past cutoff — mirrors
 *  `collectOrders`, one level simpler: a store order's own total/date is
 *  matched directly, with no per-order invoices fetch in between. */
async function collectStoreOrders(
  tabId: number,
  first: TargetPageResult & { pageKind: "store-orders" },
  charges: YnabCharge[],
  maxPages: number,
  signal?: AbortSignal,
  onProgress?: (event: ScrapeProgress) => void,
): Promise<RawTargetStoreOrder[]> {
  // No refund-only split needed here: the in-store pre-filters already hold a
  // purchase to receipts within 3 days of it.
  const cutoff = walkCutoffsFor(charges).walk;
  let result: TargetPageResult | null = first;
  let orders: RawTargetStoreOrder[] = first.orders;

  for (let page = 0; page < maxPages; page++) {
    signal?.throwIfAborted();
    if (!result) {
      console.warn(`[target] phase 5 stop: Load more produced no new in-store purchases (timeout) at ${orders.length}`);
      break;
    }
    if (result.pageKind !== "store-orders") break;
    orders = result.orders;

    onProgress?.({ phase: "listing", count: orders.length });

    const oldest = orders.reduce(
      (min, o) => (o.date && o.date < min ? o.date : min),
      "9999-12-31",
    );
    if (oldest < cutoff) {
      console.info(`[target] phase 5 stop: reached date cutoff at ${orders.length} in-store purchases`);
      break;
    }
    if (!result.hasMore) {
      console.info(`[target] phase 5 stop: no Load-more button at ${orders.length} in-store purchases`);
      break;
    }
    if (page === maxPages - 1) {
      console.info(`[target] phase 5 stop: page cap (${maxPages}) at ${orders.length} in-store purchases`);
      break;
    }

    const prevFingerprint = result.fingerprint;
    console.info(`[target] Load more in-store (have ${orders.length})`);
    await loadMore(tabId);
    result = await awaitStoreOrders(tabId, prevFingerprint);
    throwIfWall(result, ordersUrl());
  }

  return orders;
}

/** Same idea as `awaitOrders`, for the in-store tab's list. */
async function awaitStoreOrders(
  tabId: number,
  prevFingerprint: string | null,
): Promise<TargetPageResult | null> {
  try {
    return await awaitPageResult<TargetPageResult>(
      tabId,
      (r) =>
        isWall(r) ||
        (r.pageKind === "store-orders" && (prevFingerprint === null || r.fingerprint !== prevFingerprint)),
    );
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------------------
// Internal: fire-and-forget triggers — the page answers with a PAGE_RESULT.
// The ones that make Target load something pause first (see PACE_MS);
// describe() only re-reads the page already on screen, so it doesn't.
// ----------------------------------------------------------------------------

function pace(): Promise<void> {
  return jitteredDelay(PACE_MS, PACE_JITTER_MS);
}

async function navigate(tabId: number, url: string): Promise<void> {
  await pace();
  // Anything still buffered describes the page being left. The walk's first list
  // can arrive twice (the page reports itself and answers describe()), and the
  // spare would pass for the fresh /orders load before the in-store tab switch.
  clearBufferedPageResult(tabId);
  browser.tabs.update(tabId, { url }).catch(() => {});
}
function describe(tabId: number): void {
  browser.tabs.sendMessage(tabId, { type: "DESCRIBE" }).catch(() => {});
}
async function describeStoreOrders(tabId: number): Promise<void> {
  await pace();
  browser.tabs.sendMessage(tabId, { type: "DESCRIBE_STORE_ORDERS" }).catch(() => {});
}
async function loadMore(tabId: number): Promise<void> {
  await pace();
  browser.tabs.sendMessage(tabId, { type: "LOAD_MORE" }).catch(() => {});
}
