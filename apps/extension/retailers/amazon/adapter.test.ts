import { describe, expect, it, vi, beforeEach } from "vitest";
import type { YnabCharge } from "@/lib/types";
import type { AmazonPageResult } from "./page";

// The walk drives the page through @/background/tabs; mock it so we can script a
// sequence of page results and assert how the adapter coordinates them.
const { openRetailerTab, closeRetailerTab, awaitPageResult } = vi.hoisted(() => ({
  openRetailerTab: vi.fn(),
  closeRetailerTab: vi.fn(async () => {}),
  awaitPageResult: vi.fn(),
}));
vi.mock("@/background/tabs", () => ({
  openRetailerTab,
  closeRetailerTab,
  awaitPageResult,
  clearBufferedPageResult: vi.fn(),
}));

// The walk pauses between pages; stubbed so tests don't sit through the waits.
const { jitteredDelay } = vi.hoisted(() => ({ jitteredDelay: vi.fn(async () => {}) }));
vi.mock("@/lib/async", () => ({ jitteredDelay }));

import { amazonAdapter } from "./adapter";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("browser", {
    tabs: {
      update: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => {}),
    },
  });
  openRetailerTab.mockResolvedValue({ tabId: 1, weOpenedTab: true });
});

const charge = (o: Partial<YnabCharge> = {}): YnabCharge => ({
  ynabTransactionId: "tx1",
  date: "2026-06-01",
  amountCents: 1000,
  payeeName: "AMAZON",
  isRefund: false,
  ...o,
});

/** Return the queued page results in order, one per awaitPageResult call. */
function queueResults(...results: AmazonPageResult[]) {
  const q = [...results];
  awaitPageResult.mockImplementation(async () => q.shift());
}

const txRow = (orderId: string, o: Partial<{ date: string; amountCents: number }> = {}) => ({
  date: o.date ?? "2026-06-01",
  amountCents: o.amountCents ?? 1000,
  orderId,
  isRefund: false,
});

const item = () => ({
  productId: "B0X",
  title: "Widget",
  priceCents: 1000,
  quantity: 1,
  imageUrl: "img",
  refundedAmountCents: 0,
});

describe("amazonAdapter.scrapeMatchedOrders", () => {
  it("returns a signed_out block when the transactions list shows login", async () => {
    queueResults({ pageKind: "login" });
    const c = charge();
    const res = await amazonAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toEqual([]);
    expect(res.blocked).toEqual({ reason: "signed_out", charges: [c] });
  });

  it("matches a charge to its order-linked row and scrapes the order detail", async () => {
    const c = charge({ amountCents: 1000, date: "2026-06-01" });
    queueResults(
      { pageKind: "transactions", fingerprint: "p1", hasNext: false, transactions: [txRow("111-A")] },
      {
        pageKind: "order-summary",
        orderId: "111-A",
        subtotalCents: 1000,
        items: [item()],
        refund: null,
      },
    );
    const res = await amazonAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toHaveLength(1);
    expect(res.matched[0]!.order.orderId).toBe("111-A");
    expect(res.matched[0]!.order.items[0]!.unitPriceCents).toBe(1000);
    expect(res.matched[0]!.charges).toEqual([c]);
    expect(res.unmatched).toEqual([]);
  });

  it("keeps partial matches and blocks the rest when a detail page hits login mid-walk", async () => {
    const c = charge();
    queueResults(
      { pageKind: "transactions", fingerprint: "p1", hasNext: false, transactions: [txRow("111-A")] },
      { pageKind: "login" }, // the order-detail navigation landed on a sign-in wall
    );
    const res = await amazonAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toEqual([]);
    expect(res.blocked?.reason).toBe("signed_out");
    expect(res.blocked?.charges).toEqual([c]);
  });

  it("pauses before every scroll and order page (retries too) instead of firing them back-to-back", async () => {
    const summary = (orderId: string, subtotalCents: number | null): AmazonPageResult => ({
      pageKind: "order-summary", orderId, subtotalCents, items: [item()], refund: null,
    });
    queueResults(
      { pageKind: "transactions", fingerprint: "p1", hasNext: true, transactions: [txRow("111-A")] }, // → scroll
      { pageKind: "transactions", fingerprint: "p2", hasNext: false, transactions: [txRow("111-B", { amountCents: 2000 })] },
      summary("111-A", null), // unverifiable → retry
      summary("111-A", 1000),
      summary("111-B", 2000),
    );
    await amazonAdapter.scrapeMatchedOrders([
      charge({ ynabTransactionId: "tx-a", amountCents: 1000 }),
      charge({ ynabTransactionId: "tx-b", amountCents: 2000 }),
    ]);

    // Everything that makes Amazon load something, in the order it happened.
    // (DESCRIBE only re-reads the page already on screen.)
    const updates = vi.mocked(browser.tabs.update).mock;
    const sends = vi.mocked(browser.tabs.sendMessage).mock;
    const loads = [
      ...updates.calls.map(([, props], i) => ({
        what: new URL((props as unknown as { url: string }).url).searchParams.get("orderID"),
        at: updates.invocationCallOrder[i]!,
      })),
      ...sends.calls.map(([, message], i) => ({
        what: (message as { type: string }).type,
        at: sends.invocationCallOrder[i]!,
      })),
    ]
      .filter((l) => l.what !== "DESCRIBE")
      .sort((a, b) => a.at - b.at);
    expect(loads.map((l) => l.what)).toEqual(["NEXT_PAGE", "111-A", "111-A", "111-B"]);

    // One pause per load, each landing after the previous load and before its own.
    const pauses = jitteredDelay.mock.invocationCallOrder;
    expect(pauses).toHaveLength(loads.length);
    loads.forEach((load, i) => {
      expect(pauses[i]).toBeLessThan(load.at);
      if (i > 0) expect(pauses[i]).toBeGreaterThan(loads[i - 1]!.at);
    });
  });

  describe("Amazon's 'I am human' bot check", () => {
    // The real awaitPageResult resolves only on a result its predicate accepts
    // (anything else ends in a 30s timeout), so these apply the predicate too:
    // a read that doesn't await the bot check would sit on it, then move on.
    function queueAwaitedResults(...results: AmazonPageResult[]) {
      const q = [...results];
      awaitPageResult.mockImplementation(
        async (_tabId: number, predicate: (r: AmazonPageResult) => boolean) => {
          const r = q.shift();
          if (!r || !predicate(r)) throw new Error("no matching page result");
          return r;
        },
      );
    }

    it("returns a bot_check block (not signed_out) when the transactions list shows the check", async () => {
      queueAwaitedResults({ pageKind: "bot-check" });
      const c = charge();
      const res = await amazonAdapter.scrapeMatchedOrders([c]);
      expect(res.matched).toEqual([]);
      expect(res.unmatched).toEqual([]);
      expect(res.blocked).toEqual({
        reason: "bot_check",
        charges: [c],
        url: "https://www.amazon.com/cpe/yourpayments/transactions",
      });
    });

    it("stops the walk at a mid-walk check: keeps what it read, no retry, no next order", async () => {
      const read = charge({ ynabTransactionId: "tx-read", amountCents: 1000 });
      const interrupted = charge({ ynabTransactionId: "tx-interrupted", amountCents: 2000 });
      const notReached = charge({ ynabTransactionId: "tx-not-reached", amountCents: 3000 });
      queueAwaitedResults(
        {
          pageKind: "transactions",
          fingerprint: "p1",
          hasNext: false,
          transactions: [
            txRow("111-A", { amountCents: 1000 }),
            txRow("111-B", { amountCents: 2000 }),
            txRow("111-C", { amountCents: 3000 }),
          ],
        },
        { pageKind: "order-summary", orderId: "111-A", subtotalCents: 1000, items: [item()], refund: null },
        { pageKind: "bot-check" }, // 111-B's page was replaced by the check
      );
      const res = await amazonAdapter.scrapeMatchedOrders([read, interrupted, notReached]);
      expect(res.matched.map((m) => m.order.orderId)).toEqual(["111-A"]);
      expect(res.unmatched).toEqual([]); // nothing reported as a (false) no-match
      expect(res.blocked?.reason).toBe("bot_check");
      expect(res.blocked?.charges).toEqual([interrupted, notReached]);
      expect(res.blocked?.url).toContain("orderID=111-B");
      // One navigation per order opened: 111-A, then 111-B — never 111-C.
      expect(vi.mocked(browser.tabs.update)).toHaveBeenCalledTimes(2);
    });
  });

  it("matches a purchase charge when the same order also lists its full refund", async () => {
    const c = charge({ amountCents: 634, date: "2026-11-22" });
    queueResults(
      {
        pageKind: "transactions",
        fingerprint: "p1",
        hasNext: false,
        transactions: [
          { ...txRow("111-A", { amountCents: 634, date: "2026-11-26" }), isRefund: true },
          txRow("111-A", { amountCents: 634, date: "2026-11-22" }),
        ],
      },
      { pageKind: "order-summary", orderId: "111-A", subtotalCents: 634, items: [item()], refund: null },
    );
    const res = await amazonAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toHaveLength(1);
    expect(res.matched[0]!.charges).toEqual([c]);
    expect(res.unmatched).toEqual([]);
  });

  it("reports a charge with no order-linked row as unmatched (no_match)", async () => {
    const c = charge({ amountCents: 9999 }); // no row matches this amount
    queueResults({
      pageKind: "transactions",
      fingerprint: "p1",
      hasNext: false,
      transactions: [txRow("111-A", { amountCents: 1000 })],
    });
    const res = await amazonAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toEqual([]);
    expect(res.unmatched).toHaveLength(1);
    expect(res.unmatched[0]!.charge).toEqual(c);
  });

  it("reads the cap's worth of pages and doesn't scroll for one it would never read", async () => {
    // The bug this guards: at the cap the walk scrolled once more, waited for
    // the rows, and never read them.
    const found = charge({ ynabTransactionId: "tx-found", amountCents: 1000 });
    const missing = charge({ ynabTransactionId: "tx-missing", amountCents: 9999 }); // keeps the walk going
    queueResults(
      { pageKind: "transactions", fingerprint: "p1", hasNext: true, transactions: [txRow("111-A", { amountCents: 500 })] },
      // The second and last page a cap of 2 allows; its row is still matched.
      { pageKind: "transactions", fingerprint: "p2", hasNext: true, transactions: [txRow("111-B")] },
      { pageKind: "order-summary", orderId: "111-B", subtotalCents: 1000, items: [item()], refund: null },
    );

    const res = await amazonAdapter.scrapeMatchedOrders([found, missing], { maxPages: 2 });
    expect(res.matched.map((m) => m.order.orderId)).toEqual(["111-B"]);
    const turns = vi.mocked(browser.tabs.sendMessage).mock.calls
      .filter(([, message]) => (message as { type: string }).type === "NEXT_PAGE");
    expect(turns).toHaveLength(1);
  });

  it("retries a detail page whose first read is unverifiable (no subtotal), then succeeds", async () => {
    const c = charge();
    const summary = (subtotalCents: number | null): AmazonPageResult => ({
      pageKind: "order-summary",
      orderId: "111-A",
      subtotalCents,
      items: subtotalCents === null ? [] : [item()],
      refund: null,
    });
    queueResults(
      { pageKind: "transactions", fingerprint: "p1", hasNext: false, transactions: [txRow("111-A")] },
      summary(null), // first detail read: subtotal not rendered → unverifiable → retry
      summary(1000), // retry: clean read
    );
    const res = await amazonAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toHaveLength(1);
    expect(res.matched[0]!.order.orderId).toBe("111-A");
    expect(res.unmatched).toEqual([]);
  });

  it("keeps partial results (no throw) when a page-result await times out mid-pagination", async () => {
    const c = charge();
    // The very first transactions read never arrives — awaitPageResult rejects.
    awaitPageResult.mockRejectedValue(new Error("Tab 1 produced no matching page result within 30s"));
    const res = await amazonAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toEqual([]);
    expect(res.unmatched).toHaveLength(1); // surfaced as no_match, not a crash
    expect(res.blocked).toBeUndefined();
  });

  it("aborts mid-walk on an aborted signal and still cleans up the tab", async () => {
    const c = charge();
    queueResults({
      pageKind: "transactions",
      fingerprint: "p1",
      hasNext: false,
      transactions: [txRow("111-A")],
    });
    await expect(
      amazonAdapter.scrapeMatchedOrders([c], { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(closeRetailerTab).toHaveBeenCalledWith(1); // finally-block cleanup ran
  });
});
