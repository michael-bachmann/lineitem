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

  it("hands each order over as it is read, and waits for that before loading the next", async () => {
    const a = charge({ ynabTransactionId: "tx-a", amountCents: 1000 });
    const b = charge({ ynabTransactionId: "tx-b", amountCents: 2000 });
    const summary = (orderId: string): AmazonPageResult => ({
      pageKind: "order-summary", orderId, subtotalCents: 1000, items: [item()], refund: null,
    });
    queueResults(
      {
        pageKind: "transactions",
        fingerprint: "p1",
        hasNext: false,
        transactions: [txRow("111-A"), txRow("111-B", { amountCents: 2000 })],
      },
      summary("111-A"),
      summary("111-B"),
    );
    const steps: string[] = [];
    vi.mocked(browser.tabs.update).mockImplementation((async (_tabId: number, props: { url: string }) => {
      steps.push(`load ${props.url.slice(-5)}`);
    }) as never);

    const res = await amazonAdapter.scrapeMatchedOrders([a, b], {
      onOrder: async (m) => {
        await new Promise((resolve) => setTimeout(resolve));
        steps.push(`saved ${m.order.orderId}`);
        expect(m.charges).toHaveLength(1);
      },
    });

    expect(steps).toEqual(["load 111-A", "saved 111-A", "load 111-B", "saved 111-B"]);
    expect(res.matched).toHaveLength(2);
  });

  it("stops the list walk at the next page when cancelled during it", async () => {
    const c = charge({ amountCents: 9999 }); // matches nothing, so the walk would go on
    const ctrl = new AbortController();
    let page = 0;
    awaitPageResult.mockImplementation(async () => {
      page += 1;
      if (page === 2) ctrl.abort();
      return { pageKind: "transactions", fingerprint: `p${page}`, hasNext: page < 5, transactions: [txRow("111-A")] };
    });

    await expect(amazonAdapter.scrapeMatchedOrders([c], { signal: ctrl.signal })).rejects.toThrow("aborted");
    expect(page).toBe(2);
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
