import { describe, expect, it, vi, beforeEach } from "vitest";

// Mock the tab driver so the coordinator test can script page results.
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

import {
  orderMightMatch, invoiceMightSplitMatch, storeReceiptMightTenderMatch, storeReceiptMightCoverReturn,
  readWithRetry, StepUpRequired, targetAdapter,
} from "./adapter";
import type { RawTargetOrder, RawTargetInvoice, RawTargetStoreOrder } from "./scraper";
import type { TargetPageResult } from "./page";
import type { YnabCharge } from "@/lib/types";
import { NO_MATCH_REASON } from "@/lib/matcher";

const charge = (over: Partial<YnabCharge>): YnabCharge => ({
  ynabTransactionId: "tx", date: "2025-07-03", amountCents: 1000,
  payeeName: "TARGET", isRefund: false, ...over,
});

describe("orderMightMatch", () => {
  const order: RawTargetOrder = { orderId: "o1", date: "2025-07-01", orderTotalCents: 5000 };

  it("keeps a purchase charge within the placed-date window and under the total", () => {
    expect(orderMightMatch(order, [charge({ date: "2025-07-03", amountCents: 1000 })])).toBe(true);
  });

  it("skips a purchase charge more than 45 days after the order", () => {
    expect(orderMightMatch(order, [charge({ date: "2025-09-01" })])).toBe(false);
  });

  it("KEEPS a refund posting long after the order (returns process arbitrarily late)", () => {
    // The bug this guards: refunds were upper-bounded like purchases and dropped.
    expect(orderMightMatch(order, [charge({ date: "2025-09-29", isRefund: true })])).toBe(true);
  });

  it("skips a charge larger than the order total", () => {
    expect(orderMightMatch(order, [charge({ amountCents: 6000 })])).toBe(false);
  });

  it("skips a charge more than 7 days before the order was placed", () => {
    expect(orderMightMatch(order, [charge({ date: "2025-06-20" })])).toBe(false);
  });

  it("does not filter on total when the order total is unknown", () => {
    const noTotal: RawTargetOrder = { ...order, orderTotalCents: null };
    expect(orderMightMatch(noTotal, [charge({ amountCents: 999999, date: "2025-07-03" })])).toBe(true);
  });

  it("keeps an order with an unparseable date (can't safely pre-filter)", () => {
    const noDate: RawTargetOrder = { ...order, date: "" };
    expect(orderMightMatch(noDate, [charge({ date: "2025-07-03" })])).toBe(true);
  });
});

describe("invoiceMightSplitMatch", () => {
  const inv: RawTargetInvoice = { invoiceId: "i1", date: "2025-07-28", amountCents: 4390, isRefund: false };

  it("keeps an invoice whose total >= charge, within 3 days, same sign", () => {
    expect(invoiceMightSplitMatch(inv, [charge({ date: "2025-07-27", amountCents: 2890 })])).toBe(true);
  });

  it("skips an invoice whose total is below the charge", () => {
    expect(invoiceMightSplitMatch(inv, [charge({ date: "2025-07-27", amountCents: 5000 })])).toBe(false);
  });

  it("skips an invoice more than 3 days from the charge", () => {
    expect(invoiceMightSplitMatch(inv, [charge({ date: "2025-08-10", amountCents: 2890 })])).toBe(false);
  });

  it("skips on refund-sign mismatch", () => {
    expect(invoiceMightSplitMatch(inv, [charge({ date: "2025-07-27", amountCents: 2890, isRefund: true })])).toBe(false);
  });
});

describe("storeReceiptMightTenderMatch", () => {
  const receipt: RawTargetStoreOrder = { receiptId: "R", date: "2026-08-22", totalCents: 8228, isRefund: false };

  it("keeps a purchase charge strictly below the total within the date window", () => {
    expect(storeReceiptMightTenderMatch(receipt, [charge({ amountCents: 8223, date: "2026-08-22" })])).toBe(true);
  });
  it("excludes an equal amount — that's the exact list-total pairing's to claim", () => {
    expect(storeReceiptMightTenderMatch(receipt, [charge({ amountCents: 8228, date: "2026-08-22" })])).toBe(false);
  });
  it("skips refund charges and refund receipts", () => {
    expect(storeReceiptMightTenderMatch(receipt, [charge({ amountCents: 8223, date: "2026-08-22", isRefund: true })])).toBe(false);
    expect(storeReceiptMightTenderMatch({ ...receipt, isRefund: true }, [charge({ amountCents: 8223, date: "2026-08-22" })])).toBe(false);
  });
});

describe("storeReceiptMightCoverReturn", () => {
  const receipt: RawTargetStoreOrder = { receiptId: "R", date: "2026-04-07", totalCents: 10065, isRefund: false };

  it("keeps a refund at/below the total, even one posting long after the receipt", () => {
    expect(storeReceiptMightCoverReturn(receipt, [charge({ amountCents: 6765, date: "2026-09-01", isRefund: true })])).toBe(true);
  });
  it("skips a refund above the receipt's total", () => {
    expect(storeReceiptMightCoverReturn(receipt, [charge({ amountCents: 20000, date: "2026-05-01", isRefund: true })])).toBe(false);
  });
  it("skips purchase charges and refunds posting well before the receipt", () => {
    expect(storeReceiptMightCoverReturn(receipt, [charge({ amountCents: 6765, date: "2026-05-01" })])).toBe(false);
    expect(storeReceiptMightCoverReturn(receipt, [charge({ amountCents: 6765, date: "2026-03-01", isRefund: true })])).toBe(false);
  });
});

describe("readWithRetry", () => {
  it("returns the result without retrying when the read succeeds", async () => {
    const read = vi.fn(async () => "ok");
    await expect(readWithRetry("x", read)).resolves.toBe("ok");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("retries once and succeeds when the first read fails (a transient hang)", async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(new Error("hung"))
      .mockResolvedValueOnce("ok");
    await expect(readWithRetry("x", read)).resolves.toBe("ok");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rethrows after the retry also fails (caller skips this page)", async () => {
    const read = vi.fn(async () => { throw new Error("still hung"); });
    await expect(readWithRetry("x", read)).rejects.toThrow("still hung");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry a StepUpRequired (the whole session is gated)", async () => {
    const read = vi.fn(async () => { throw new StepUpRequired(); });
    await expect(readWithRetry("x", read)).rejects.toBeInstanceOf(StepUpRequired);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("targetAdapter.scrapeMatchedOrders (coordinator)", () => {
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

  function queueResults(...results: TargetPageResult[]) {
    const q = [...results];
    awaitPageResult.mockImplementation(async () => q.shift());
  }

  it("returns signed_out when the orders list shows login", async () => {
    queueResults({ pageKind: "login" });
    const c = charge({});
    const res = await targetAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toEqual([]);
    expect(res.blocked).toEqual({ reason: "signed_out", charges: [c] });
    expect(closeRetailerTab).toHaveBeenCalledWith(1); // finally-block cleanup ran
  });

  it("surfaces a step_up block with the gated URL and keeps partial results when a gated page hits login", async () => {
    const c = charge({ amountCents: 1000, date: "2026-06-01" });
    queueResults(
      {
        pageKind: "orders",
        hasMore: false,
        fingerprint: "f1",
        orders: [{ orderId: "O1", date: "2026-06-01", orderTotalCents: 5000 }],
      },
      { pageKind: "login" }, // the invoices navigation landed on Target's step-up
    );
    const res = await targetAdapter.scrapeMatchedOrders([c]);
    expect(res.matched).toEqual([]);
    expect(res.blocked?.reason).toBe("step_up");
    expect(res.blocked?.charges).toEqual([c]);
    expect(res.blocked?.url).toContain("/orders/O1/invoices");
  });

  it("pauses before every page load, Load more, and in-store tab switch instead of firing them back-to-back", async () => {
    const order = { orderId: "O1", date: "2026-06-01", orderTotalCents: 5000 };
    queueResults(
      { pageKind: "orders", hasMore: true, fingerprint: "f1", orders: [order] }, // → Load more
      { pageKind: "orders", hasMore: false, fingerprint: "f2", orders: [order] },
      { pageKind: "invoices", orderId: "O1", invoices: [] }, // → no match, on to in-store
      { pageKind: "orders", hasMore: false, fingerprint: "f2", orders: [order] }, // back on /orders
      { pageKind: "store-orders", hasMore: false, fingerprint: "s", orders: [] },
    );
    await targetAdapter.scrapeMatchedOrders([charge({ amountCents: 1000, date: "2026-06-01" })]);

    // Everything that makes Target load something, in the order it happened.
    // (DESCRIBE only re-reads the page already on screen.)
    const sends = vi.mocked(browser.tabs.sendMessage).mock;
    const loads = [
      ...vi.mocked(browser.tabs.update).mock.calls.map(([, props], i) => ({
        what: (props as { url: string }).url,
        at: vi.mocked(browser.tabs.update).mock.invocationCallOrder[i]!,
      })),
      ...sends.calls.map(([, message], i) => ({
        what: (message as { type: string }).type,
        at: sends.invocationCallOrder[i]!,
      })),
    ]
      .filter((l) => l.what !== "DESCRIBE")
      .sort((a, b) => a.at - b.at);
    expect(loads.map((l) => l.what)).toEqual([
      "LOAD_MORE",
      "https://www.target.com/orders/O1/invoices",
      "https://www.target.com/orders",
      "DESCRIBE_STORE_ORDERS",
    ]);

    // One pause per load, each landing after the previous load and before its own.
    const pauses = jitteredDelay.mock.invocationCallOrder;
    expect(pauses).toHaveLength(loads.length);
    loads.forEach((load, i) => {
      expect(pauses[i]).toBeLessThan(load.at);
      if (i > 0) expect(pauses[i]).toBeGreaterThan(loads[i - 1]!.at);
    });
  });

  describe("Target's 'Press & hold' bot check", () => {
    // The real awaitPageResult resolves only on a result its predicate accepts
    // (anything else ends in a 30s timeout), so these apply the predicate too:
    // a read that doesn't await the bot check would sit on it, then move on.
    function queueAwaitedResults(...results: TargetPageResult[]) {
      const q = [...results];
      awaitPageResult.mockImplementation(
        async (_tabId: number, predicate: (r: TargetPageResult) => boolean) => {
          const r = q.shift();
          if (!r || !predicate(r)) throw new Error("no matching page result");
          return r;
        },
      );
    }

    it("returns a bot_check block (not signed_out) when the orders list shows the check", async () => {
      queueAwaitedResults({ pageKind: "bot-check" });
      const c = charge({});
      const res = await targetAdapter.scrapeMatchedOrders([c]);
      expect(res.matched).toEqual([]);
      expect(res.unmatched).toEqual([]);
      expect(res.blocked).toMatchObject({ reason: "bot_check", charges: [c] });
    });

    it("stops the walk at a mid-walk check: one bot_check block, and no navigating away from it", async () => {
      const c = charge({ amountCents: 1000, date: "2026-06-01" });
      queueAwaitedResults(
        {
          pageKind: "orders",
          hasMore: false,
          fingerprint: "f1",
          orders: [
            { orderId: "O1", date: "2026-06-01", orderTotalCents: 5000 },
            { orderId: "O2", date: "2026-06-01", orderTotalCents: 5000 },
          ],
        },
        { pageKind: "bot-check" }, // O1's invoices page was interrupted by the check
      );
      const res = await targetAdapter.scrapeMatchedOrders([c]);
      expect(res.blocked?.reason).toBe("bot_check");
      expect(res.blocked?.charges).toEqual([c]);
      expect(res.blocked?.url).toContain("/orders/O1/invoices");
      // Nothing is reported as a (false) no-match, and the check stays on
      // screen for the user: the one navigation that hit it — no retry, no
      // moving on to O2, no trip back to the orders list.
      expect(res.unmatched).toEqual([]);
      expect(vi.mocked(browser.tabs.update)).toHaveBeenCalledTimes(1);
    });
  });

  it("walks orders → invoices → invoice-detail → images and builds the matched order", async () => {
    const c = charge({ amountCents: 1000, date: "2026-06-01" });
    queueResults(
      {
        pageKind: "orders",
        hasMore: false,
        fingerprint: "f1",
        orders: [{ orderId: "O1", date: "2026-06-01", orderTotalCents: 5000 }],
      },
      {
        pageKind: "invoices",
        orderId: "O1",
        invoices: [{ invoiceId: "INV1", date: "2026-06-01", amountCents: 1000, isRefund: false }],
      },
      {
        pageKind: "invoice-detail",
        orderId: "O1",
        invoiceId: "INV1",
        detail: {
          isRefund: false,
          items: [{ productId: "P1", title: "Thing", unitPriceCents: 1000, quantity: 1, amountCents: 1000 }],
          itemSubtotalCents: 1000,
          invoiceTotalCents: 1000,
          paymentLines: [{ cardLabel: "visa", isGiftCard: false, amountCents: 1000 }],
        },
      },
      { pageKind: "order-images", orderId: "O1", imageMap: { P1: "img-url" } },
    );

    const res = await targetAdapter.scrapeMatchedOrders([c]);
    expect(res.blocked).toBeUndefined();
    expect(res.unmatched).toEqual([]);
    expect(res.matched).toHaveLength(1);
    expect(res.matched[0]!.order.orderId).toBe("O1");
    expect(res.matched[0]!.order.items[0]).toMatchObject({ productId: "P1", imageUrl: "img-url" });
    expect(res.matched[0]!.charges).toEqual([c]);
  });

  it("hands each online order over as it is read, and waits for that before loading the next", async () => {
    const a = charge({ ynabTransactionId: "tx-a", amountCents: 1000, date: "2026-06-01" });
    const b = charge({ ynabTransactionId: "tx-b", amountCents: 2000, date: "2026-06-01" });
    const detail = (invoiceId: string, cents: number): TargetPageResult => ({
      pageKind: "invoice-detail",
      orderId: "O1",
      invoiceId,
      detail: {
        isRefund: false,
        items: [{ productId: "P1", title: "Thing", unitPriceCents: cents, quantity: 1, amountCents: cents }],
        itemSubtotalCents: cents,
        invoiceTotalCents: cents,
        paymentLines: [{ cardLabel: "visa", isGiftCard: false, amountCents: cents }],
      },
    });
    queueResults(
      {
        pageKind: "orders",
        hasMore: false,
        fingerprint: "f1",
        orders: [{ orderId: "O1", date: "2026-06-01", orderTotalCents: 5000 }],
      },
      {
        pageKind: "invoices",
        orderId: "O1",
        invoices: [
          { invoiceId: "INV1", date: "2026-06-01", amountCents: 1000, isRefund: false },
          { invoiceId: "INV2", date: "2026-06-01", amountCents: 2000, isRefund: false },
        ],
      },
      detail("INV1", 1000),
      { pageKind: "order-images", orderId: "O1", imageMap: {} },
      detail("INV2", 2000),
    );
    const steps: string[] = [];
    vi.mocked(browser.tabs.update).mockImplementation((async (_tabId: number, props: { url: string }) => {
      if (/INV/.test(props.url)) steps.push(`load ${/INV\d/.exec(props.url)![0]}`);
    }) as never);

    await targetAdapter.scrapeMatchedOrders([a, b], {
      onOrder: async (m) => {
        await new Promise((resolve) => setTimeout(resolve));
        steps.push(`saved ${m.charges[0]!.ynabTransactionId}`);
      },
    });

    expect(steps).toEqual(["load INV1", "saved tx-a", "load INV2", "saved tx-b"]);
  });

  describe("a pending refund reaches back a return window", () => {
    // Real case: a 12/19 in-store return of an item from an 11/14 online
    // order. The refund is an invoice on that order, but the list walk stopped
    // at the first page (its oldest order predates the charge by more than 3
    // days), so the 11/14 order on the next page was never collected.
    const recent: RawTargetOrder = { orderId: "NEW", date: "2026-12-01", orderTotalCents: 5000 };
    const refund = charge({ ynabTransactionId: "yt-r", amountCents: 11541, date: "2026-12-19", isRefund: true });

    it("loads orders older than the charge and matches the refund to its original order", async () => {
      const original: RawTargetOrder = { orderId: "OLD", date: "2026-11-14", orderTotalCents: 13657 };
      queueResults(
        { pageKind: "orders", hasMore: true, fingerprint: "f1", orders: [recent] },
        { pageKind: "orders", hasMore: false, fingerprint: "f2", orders: [recent, original] },
        {
          pageKind: "invoices",
          orderId: "OLD",
          invoices: [
            { invoiceId: "INV1", date: "2026-11-14", amountCents: 13657, isRefund: false },
            { invoiceId: "REF1", date: "2026-12-19", amountCents: 11541, isRefund: true },
          ],
        },
        {
          pageKind: "invoice-detail",
          orderId: "OLD",
          invoiceId: "REF1",
          detail: {
            isRefund: true,
            items: [{ productId: "P1", title: "Starter Set", unitPriceCents: 10516, quantity: 1, amountCents: 10516 }],
            itemSubtotalCents: 10516,
            invoiceTotalCents: 11541,
            paymentLines: [{ cardLabel: "AmEx", isGiftCard: false, amountCents: 11541 }],
          },
        },
        { pageKind: "order-images", orderId: "OLD", imageMap: {} },
      );

      const res = await targetAdapter.scrapeMatchedOrders([refund]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0]!.order.orderId).toBe("OLD");
      expect(res.matched[0]!.order.refund).toEqual({ itemCents: 10516, taxCents: 1025, totalCents: 11541 });
      expect(res.matched[0]!.charges).toEqual([refund]);
    });

    it("opens the older orders for the refund only, not for a purchase that is still unmatched", async () => {
      const purchase = charge({ ynabTransactionId: "yt-p", amountCents: 4695, date: "2026-12-19" });
      // Placed 29 days before the purchase and above its amount, so it would
      // pass the purchase pre-filter — but it was only loaded for the refund,
      // which it is too small to hold.
      const older: RawTargetOrder = { orderId: "MID", date: "2026-11-20", orderTotalCents: 9929 };
      queueResults(
        { pageKind: "orders", hasMore: true, fingerprint: "f1", orders: [recent] },
        { pageKind: "orders", hasMore: false, fingerprint: "f2", orders: [recent, older] },
        { pageKind: "invoices", orderId: "NEW", invoices: [] },
        { pageKind: "orders", hasMore: false, fingerprint: "f2", orders: [recent, older] }, // back on /orders
        { pageKind: "store-orders", hasMore: false, fingerprint: "s", orders: [] },
      );

      const res = await targetAdapter.scrapeMatchedOrders([refund, purchase]);
      expect(res.matched).toEqual([]);
      expect(res.unmatched).toHaveLength(2);
      expect(vi.mocked(browser.tabs.update).mock.calls.map(([, props]) => (props as { url: string }).url)).toEqual([
        "https://www.target.com/orders/NEW/invoices",
        "https://www.target.com/orders",
      ]);
    });
  });

  // Phase 5: in-store purchases. Every scenario below starts with an empty
  // online orders list (phases 1-4 are no-ops), so Phase 5 always runs. Two
  // "orders" results are queued before the in-store ones: the first read and
  // the "get back to /orders" read Phase 5 does before switching tabs.
  const emptyOnlineOrders: TargetPageResult = {
    pageKind: "orders", orders: [], hasMore: false, fingerprint: "empty",
  };

  describe("Phase 5a — pure in-store receipts", () => {
    it("matches a pure in-store purchase by list-card total and builds the order", async () => {
      const c = charge({ amountCents: 400, date: "2026-04-07", isRefund: false });
      queueResults(
        emptyOnlineOrders,
        emptyOnlineOrders,
        {
          pageKind: "store-orders",
          orders: [{ receiptId: "R1", date: "2026-04-07", totalCents: 400, isRefund: false }],
          hasMore: false,
          fingerprint: "s1",
        },
        {
          pageKind: "store-purchase-detail",
          receiptId: "R1",
          detail: {
            sections: [{
              isRefund: false,
              date: "2026-04-07",
              items: [{ productId: "P1", title: "Thing", unitPriceCents: 400, quantity: 1, amountCents: 400 }],
              itemSubtotalCents: 400,
            }],
            invoiceTotalCents: 400,
            paymentLines: [{ cardLabel: "Visa", isGiftCard: false, amountCents: 400 }],
          },
          imageMap: { P1: "img-url" },
        },
      );

      const res = await targetAdapter.scrapeMatchedOrders([c]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0]!.order.orderId).toBe("instore-R1");
      expect(res.matched[0]!.order.refund).toBeNull();
      expect(res.matched[0]!.charges).toEqual([c]);
    });

    it("matches a pure in-store refund by list-card total and builds the refund order", async () => {
      const c = charge({ amountCents: 1200, date: "2026-05-03", isRefund: true });
      queueResults(
        emptyOnlineOrders,
        emptyOnlineOrders,
        {
          pageKind: "store-orders",
          orders: [{ receiptId: "R2", date: "2026-05-03", totalCents: 1200, isRefund: true }],
          hasMore: false,
          fingerprint: "s1",
        },
        {
          pageKind: "store-purchase-detail",
          receiptId: "R2",
          detail: {
            sections: [{
              isRefund: true,
              date: "2026-05-03",
              items: [{ productId: "P2", title: "Returned Item", unitPriceCents: 1200, quantity: 1, amountCents: 1200 }],
              itemSubtotalCents: 1200,
            }],
            invoiceTotalCents: 1200,
            paymentLines: [{ cardLabel: "Visa", isGiftCard: false, amountCents: 1200 }],
          },
          imageMap: {},
        },
      );

      const res = await targetAdapter.scrapeMatchedOrders([c]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0]!.order.orderId).toBe("instore-R2");
      expect(res.matched[0]!.order.refund).toEqual({ itemCents: 1200, taxCents: 0, totalCents: 1200 });
      expect(res.matched[0]!.charges).toEqual([c]);
    });

    it("leaves a charge with no matching in-store receipt unmatched", async () => {
      const c = charge({ amountCents: 999999, date: "2026-04-07", isRefund: false });
      queueResults(
        emptyOnlineOrders,
        emptyOnlineOrders,
        {
          pageKind: "store-orders",
          // totalCents (100) is below the charge amount, so Phase 5b's
          // "could this cover a remaining charge" prefilter also skips it —
          // no detail page read should be attempted.
          orders: [{ receiptId: "R3", date: "2026-04-07", totalCents: 100, isRefund: false }],
          hasMore: false,
          fingerprint: "s1",
        },
      );

      const res = await targetAdapter.scrapeMatchedOrders([c]);
      expect(res.matched).toEqual([]);
      expect(res.unmatched).toEqual([{ charge: c, reason: NO_MATCH_REASON }]);
      expect(awaitPageResult).toHaveBeenCalledTimes(3);
    });
  });

  describe("Phase 5a′ — card charge below the receipt's displayed total", () => {
    // Real shape confirmed live on receipt /orders/stores/6234-3294-0074-1943:
    // a post-total Reusable Bag Discount ($0.05) makes the card charge $82.23
    // while the list card and receipt total both say $82.28 — only the detail
    // page's tender line carries the amount YNAB sees.
    const bagDiscountStoreOrder: TargetPageResult = {
      pageKind: "store-orders",
      orders: [{ receiptId: "R6", date: "2026-08-22", totalCents: 8228, isRefund: false }],
      hasMore: false,
      fingerprint: "s1",
    };
    const bagDiscountDetail: TargetPageResult = {
      pageKind: "store-purchase-detail",
      receiptId: "R6",
      detail: {
        sections: [{
          isRefund: false,
          date: "2026-08-22",
          items: [{ productId: "P1", title: "Fairlife", unitPriceCents: 8228, quantity: 1, amountCents: 8228 }],
          itemSubtotalCents: 8228,
        }],
        invoiceTotalCents: 8228,
        paymentLines: [{ cardLabel: "AmEx", isGiftCard: false, amountCents: 8223 }],
      },
      imageMap: {},
    };

    it("matches the charge against the detail page's card tender line", async () => {
      const c = charge({ amountCents: 8223, date: "2026-08-22", isRefund: false });
      queueResults(emptyOnlineOrders, emptyOnlineOrders, bagDiscountStoreOrder, bagDiscountDetail);

      const res = await targetAdapter.scrapeMatchedOrders([c]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0]!.order.orderId).toBe("instore-R6");
      expect(res.matched[0]!.order.refund).toBeNull();
      expect(res.matched[0]!.charges).toEqual([c]);
    });

    it("fails closed when no card tender line equals the charge", async () => {
      const c = charge({ amountCents: 8220, date: "2026-08-22", isRefund: false });
      queueResults(emptyOnlineOrders, emptyOnlineOrders, bagDiscountStoreOrder, bagDiscountDetail);

      const res = await targetAdapter.scrapeMatchedOrders([c]);
      expect(res.matched).toEqual([]);
      expect(res.unmatched).toEqual([{ charge: c, reason: NO_MATCH_REASON }]);
    });

    it("does not open a receipt whose displayed total is at or below the charge", async () => {
      const c = charge({ amountCents: 8300, date: "2026-08-22", isRefund: false });
      queueResults(emptyOnlineOrders, emptyOnlineOrders, bagDiscountStoreOrder);

      const res = await targetAdapter.scrapeMatchedOrders([c]);
      expect(res.matched).toEqual([]);
      expect(res.unmatched).toEqual([{ charge: c, reason: NO_MATCH_REASON }]);
      expect(awaitPageResult).toHaveBeenCalledTimes(3);
    });
  });

  describe("Phase 5a/5b — mixed (purchase + later return) in-store receipts", () => {
    // Real shape/numbers confirmed live on receipt
    // /orders/stores/6097-1430-0171-4403, corrected after live testing: the
    // list card's total ($100.65) IS the real original purchase charge (not
    // netted against the later return), and list-level isRefund is false
    // (every in-store list card says "Purchased", even a later-returned one).
    // The $67.65 refund is a separate, later charge with no displayed total
    // of its own on the page.
    const mixedStoreOrder: TargetPageResult = {
      pageKind: "store-orders",
      orders: [{ receiptId: "R4", date: "2026-04-07", totalCents: 10065, isRefund: false }],
      hasMore: false,
      fingerprint: "s1",
    };
    const mixedDetail: TargetPageResult = {
      pageKind: "store-purchase-detail",
      receiptId: "R4",
      detail: {
        sections: [
          {
            isRefund: false,
            date: "2026-04-07",
            items: [{ productId: "P1", title: "Plush", unitPriceCents: 3048, quantity: 1, amountCents: 3048 }],
            itemSubtotalCents: 3048,
          },
          {
            isRefund: true,
            date: "2026-05-03",
            items: [{ productId: "P2", title: "Returned Widget", unitPriceCents: 6250, quantity: 1, amountCents: 6250 }],
            itemSubtotalCents: 6250,
          },
        ],
        invoiceTotalCents: 10065,
        paymentLines: [{ cardLabel: "Visa", isGiftCard: false, amountCents: 10065 }],
      },
      imageMap: {},
    };

    it("matches the purchase charge to the FULL receipt (both sections) via Phase 5a, and the later refund via Phase 5b", async () => {
      const purchase = charge({ ynabTransactionId: "yt-p", amountCents: 10065, date: "2026-04-07", isRefund: false });
      const refund = charge({ ynabTransactionId: "yt-r", amountCents: 6765, date: "2026-05-02", isRefund: true });
      // The receipt is opened exactly once: the purchase build and the
      // return-section refund match both come from that single read.
      queueResults(emptyOnlineOrders, emptyOnlineOrders, mixedStoreOrder, mixedDetail);

      const res = await targetAdapter.scrapeMatchedOrders([purchase, refund]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(2);

      const byTx = new Map(res.matched.map((m) => [m.charges[0]!.ynabTransactionId, m]));
      const purchaseMatch = byTx.get("yt-p")!;
      expect(purchaseMatch.order.orderId).toBe("instore-R4");
      expect(purchaseMatch.order.refund).toBeNull();
      // Reconciles against BOTH sections' items (one from each), not just
      // the "Purchased" section's.
      expect(purchaseMatch.order.items).toHaveLength(2);
      expect(purchaseMatch.order.displayedItemsSubtotalCents).toBe(3048 + 6250);

      const refundMatch = byTx.get("yt-r")!;
      expect(refundMatch.order.orderId).toBe("instore-R4");
      expect(refundMatch.order.refund).toEqual({ itemCents: 6250, taxCents: 515, totalCents: 6765 });
      expect(refundMatch.order.items).toHaveLength(1);
    });

    it("hands over everything one receipt resolves", async () => {
      const purchase = charge({ ynabTransactionId: "yt-p", amountCents: 10065, date: "2026-04-07", isRefund: false });
      const refund = charge({ ynabTransactionId: "yt-r", amountCents: 6765, date: "2026-05-02", isRefund: true });
      queueResults(emptyOnlineOrders, emptyOnlineOrders, mixedStoreOrder, mixedDetail);
      const onOrder = vi.fn(async () => {});

      const res = await targetAdapter.scrapeMatchedOrders([purchase, refund], { onOrder });

      expect(onOrder.mock.calls).toEqual(res.matched.map((m) => [m]));
      expect(onOrder).toHaveBeenCalledTimes(2);
    });

    it("matches a refund charge on its own via Phase 5b even when the purchase side isn't in this batch", async () => {
      const refund = charge({ ynabTransactionId: "yt-r", amountCents: 6765, date: "2026-05-02", isRefund: true });
      // Phase 5a never opens the receipt (no purchase-direction charge to
      // match its list total), so only one detail read happens.
      queueResults(emptyOnlineOrders, emptyOnlineOrders, mixedStoreOrder, mixedDetail);

      const res = await targetAdapter.scrapeMatchedOrders([refund]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0]!.charges).toEqual([refund]);
      expect(res.matched[0]!.order.refund).toEqual({ itemCents: 6250, taxCents: 515, totalCents: 6765 });
    });

    it("loads receipts older than the refund to reach the one it was returned from", async () => {
      const refund = charge({ ynabTransactionId: "yt-r", amountCents: 6765, date: "2026-05-02", isRefund: true });
      // The first page already ends more than 3 days before the refund, and
      // its receipt is too small to hold it; the original is on the next page.
      const later: RawTargetStoreOrder = { receiptId: "R9", date: "2026-04-20", totalCents: 500, isRefund: false };
      queueResults(
        emptyOnlineOrders,
        emptyOnlineOrders,
        { pageKind: "store-orders", orders: [later], hasMore: true, fingerprint: "s0" },
        { ...mixedStoreOrder, orders: [later, ...mixedStoreOrder.orders] },
        mixedDetail,
      );

      const res = await targetAdapter.scrapeMatchedOrders([refund]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0]!.order.orderId).toBe("instore-R4");
      expect(res.matched[0]!.charges).toEqual([refund]);
    });

    it("fails safe (no guess) when more than one remaining charge plausibly matches the return section", async () => {
      const refundA = charge({ ynabTransactionId: "yt-ra", amountCents: 6765, date: "2026-05-02", isRefund: true });
      const refundB = charge({ ynabTransactionId: "yt-rb", amountCents: 6800, date: "2026-05-04", isRefund: true });
      queueResults(emptyOnlineOrders, emptyOnlineOrders, mixedStoreOrder, mixedDetail);

      const res = await targetAdapter.scrapeMatchedOrders([refundA, refundB]);
      expect(res.matched).toEqual([]);
      expect(res.unmatched).toHaveLength(2);
      expect(res.unmatched.map((u) => u.charge.ynabTransactionId).sort()).toEqual(["yt-ra", "yt-rb"]);
    });
  });

  describe("Phase 5a/5b — fully-returned in-store receipt (single 'Return complete' section)", () => {
    // A receipt whose items were ALL later returned renders as one section
    // (heading "Return complete", section.isRefund true) rather than two — but
    // the list card still says "Purchased" with the full original total (same
    // as the mixed case above). The bug this guards: Phase 5a used to key off
    // the section's own isRefund (true here) instead of the charge it actually
    // matched (a purchase charge, since list-level isRefund is always false),
    // sending a purchase charge into buildRefundOrder.
    const fullyReturnedStoreOrder: TargetPageResult = {
      pageKind: "store-orders",
      orders: [{ receiptId: "R5", date: "2026-06-01", totalCents: 5000, isRefund: false }],
      hasMore: false,
      fingerprint: "s1",
    };
    const fullyReturnedDetail: TargetPageResult = {
      pageKind: "store-purchase-detail",
      receiptId: "R5",
      detail: {
        sections: [{
          isRefund: true,
          date: "2026-06-15",
          items: [{ productId: "P1", title: "Returned Everything", unitPriceCents: 4500, quantity: 1, amountCents: 4500 }],
          itemSubtotalCents: 4500,
        }],
        invoiceTotalCents: 5000,
        paymentLines: [{ cardLabel: "Visa", isGiftCard: false, amountCents: 5000 }],
      },
      imageMap: {},
    };

    it("matches the purchase charge to the receipt as a PURCHASE (not a refund) via Phase 5a, and the separate refund via Phase 5b", async () => {
      const purchase = charge({ ynabTransactionId: "yt-p", amountCents: 5000, date: "2026-06-01", isRefund: false });
      const refund = charge({ ynabTransactionId: "yt-r", amountCents: 4700, date: "2026-06-16", isRefund: true });
      queueResults(emptyOnlineOrders, emptyOnlineOrders, fullyReturnedStoreOrder, fullyReturnedDetail);

      const res = await targetAdapter.scrapeMatchedOrders([purchase, refund]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(2);

      const byTx = new Map(res.matched.map((m) => [m.charges[0]!.ynabTransactionId, m]));
      const purchaseMatch = byTx.get("yt-p")!;
      expect(purchaseMatch.order.orderId).toBe("instore-R5");
      // The core regression: a purchase charge must build a purchase order,
      // never buildRefundOrder, regardless of the section's own heading.
      expect(purchaseMatch.order.refund).toBeNull();
      expect(purchaseMatch.order.items).toHaveLength(1);
      expect(purchaseMatch.order.displayedItemsSubtotalCents).toBe(4500);

      const refundMatch = byTx.get("yt-r")!;
      expect(refundMatch.order.orderId).toBe("instore-R5");
      expect(refundMatch.order.refund).toEqual({ itemCents: 4500, taxCents: 200, totalCents: 4700 });
    });

    it("still matches the purchase charge alone when no refund charge is in this batch (return stays unmatched)", async () => {
      const purchase = charge({ ynabTransactionId: "yt-p", amountCents: 5000, date: "2026-06-01", isRefund: false });
      queueResults(emptyOnlineOrders, emptyOnlineOrders, fullyReturnedStoreOrder, fullyReturnedDetail);

      const res = await targetAdapter.scrapeMatchedOrders([purchase]);
      expect(res.unmatched).toEqual([]);
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0]!.order.refund).toBeNull();
    });
  });

  describe("page cap (maxPages)", () => {
    // The bug this guards: at the cap the walk fired one more Load more, waited
    // for it, and never read what it returned.
    const loadMores = () =>
      vi.mocked(browser.tabs.sendMessage).mock.calls
        .filter(([, message]) => (message as { type: string }).type === "LOAD_MORE").length;

    it("reads the cap's worth of order pages and doesn't load one it would never read", async () => {
      const c = charge({ amountCents: 1000, date: "2026-06-01" });
      const small: RawTargetOrder = { orderId: "O1", date: "2026-06-01", orderTotalCents: 500 }; // below the charge: never opened
      const big: RawTargetOrder = { orderId: "O2", date: "2026-06-01", orderTotalCents: 5000 };
      queueResults(
        { pageKind: "orders", hasMore: true, fingerprint: "f1", orders: [small] },
        // The second and last page a cap of 2 allows; its order is still used.
        { pageKind: "orders", hasMore: true, fingerprint: "f2", orders: [small, big] },
        { pageKind: "invoices", orderId: "O2", invoices: [] },
        { pageKind: "orders", hasMore: true, fingerprint: "f2", orders: [small, big] }, // back on /orders
        { pageKind: "store-orders", hasMore: false, fingerprint: "s", orders: [] },
      );

      await targetAdapter.scrapeMatchedOrders([c], { maxPages: 2 });
      expect(loadMores()).toBe(1);
      expect(vi.mocked(browser.tabs.update).mock.calls.map(([, props]) => (props as { url: string }).url))
        .toContain("https://www.target.com/orders/O2/invoices");
    });

    it("does the same for the in-store list", async () => {
      const c = charge({ amountCents: 400, date: "2026-04-07" });
      const other: RawTargetStoreOrder = { receiptId: "R0", date: "2026-04-07", totalCents: 100, isRefund: false };
      const mine: RawTargetStoreOrder = { receiptId: "R1", date: "2026-04-07", totalCents: 400, isRefund: false };
      queueResults(
        emptyOnlineOrders,
        emptyOnlineOrders,
        { pageKind: "store-orders", orders: [other], hasMore: true, fingerprint: "s1" },
        { pageKind: "store-orders", orders: [other, mine], hasMore: true, fingerprint: "s2" },
        {
          pageKind: "store-purchase-detail",
          receiptId: "R1",
          detail: {
            sections: [{
              isRefund: false,
              date: "2026-04-07",
              items: [{ productId: "P1", title: "Thing", unitPriceCents: 400, quantity: 1, amountCents: 400 }],
              itemSubtotalCents: 400,
            }],
            invoiceTotalCents: 400,
            paymentLines: [{ cardLabel: "Visa", isGiftCard: false, amountCents: 400 }],
          },
          imageMap: {},
        },
      );

      const res = await targetAdapter.scrapeMatchedOrders([c], { maxPages: 2 });
      expect(loadMores()).toBe(1);
      expect(res.matched.map((m) => m.order.orderId)).toEqual(["instore-R1"]);
    });
  });
});
