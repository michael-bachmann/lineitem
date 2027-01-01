import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getSettingsMock,
  getTransactionsSinceMock,
  getAllocatedTransactionMock,
  putAllocatedTransactionsMock,
  getRetailerForPayeeMock,
  scrapeMatchedOrdersMock,
  getAdapterMock,
  learnFromApprovalMock,
  verifyScrapeMock,
  distributeOrderMock,
} = vi.hoisted(() => ({
  getSettingsMock: vi.fn(),
  getTransactionsSinceMock: vi.fn(),
  getAllocatedTransactionMock: vi.fn(),
  putAllocatedTransactionsMock: vi.fn(async (_rows: readonly { ynabTransactionId: string }[]) => {}),
  getRetailerForPayeeMock: vi.fn(),
  scrapeMatchedOrdersMock: vi.fn(),
  getAdapterMock: vi.fn(),
  learnFromApprovalMock: vi.fn(
    async (
      _planId: string,
      _retailer: string,
      _entries: readonly { productId: string; title: string; categoryId: string }[],
      _lastSeen?: string,
    ) => {},
  ),
  verifyScrapeMock: vi.fn(),
  distributeOrderMock: vi.fn(),
}));

vi.mock("@/lib/settings", () => ({ getSettings: getSettingsMock }));
vi.mock("@/lib/ynab", () => ({ getTransactionsSince: getTransactionsSinceMock }));
vi.mock("@/lib/db", () => ({
  getAllocatedTransaction: getAllocatedTransactionMock,
  putAllocatedTransactions: putAllocatedTransactionsMock,
}));
vi.mock("@/lib/registry", () => ({ getRetailerForPayee: getRetailerForPayeeMock }));
vi.mock("@/retailers/registry", () => ({ getAdapter: getAdapterMock }));
vi.mock("./approval", () => ({ learnFromApproval: learnFromApprovalMock }));
vi.mock("@/lib/verify-scrape", () => ({ verifyScrape: verifyScrapeMock }));
vi.mock("@/lib/distribution", () => ({ distributeOrder: distributeOrderMock }));

import { runBackfill } from "./backfill";
import { READ_FAILED_REASON } from "@/lib/matcher";
import type {
  RetailerAdapter,
  ScrapedOrder,
  YnabCharge,
  YnabTransaction,
} from "@/lib/types";

type ScrapeOptions = NonNullable<Parameters<RetailerAdapter["scrapeMatchedOrders"]>[1]>;

function tx(overrides: Partial<YnabTransaction> = {}): YnabTransaction {
  return {
    id: "tx-1",
    date: "2026-04-01",
    amount: -10000,
    payee_name: "AMAZON.COM",
    category_id: "cat-groceries",
    category_name: "Groceries",
    approved: true,
    subtransactions: [],
    ...overrides,
  };
}

function order(overrides: Partial<ScrapedOrder> = {}): ScrapedOrder {
  return {
    retailer: "amazon",
    orderId: "111-2222222-3333333",
    items: [
      { productId: "A1", title: "Paper towels", imageUrl: "", unitPriceCents: 500, quantity: 1, refundedAmountCents: 0 },
      { productId: "A2", title: "Trash bags", imageUrl: "", unitPriceCents: 500, quantity: 1, refundedAmountCents: 0 },
    ],
    displayedItemsSubtotalCents: 1000,
    refund: null,
    ...overrides,
  };
}

function allocatedTx(
  overrides: Partial<import("@/lib/types").AllocatedTransaction> = {},
): import("@/lib/types").AllocatedTransaction {
  return {
    ynabTransactionId: "tx-1",
    orderKey: "amazon:111-2222222-3333333",
    retailer: "amazon",
    date: "2026-04-01",
    amountCents: 1000,
    isRefund: false,
    items: [],
    ...overrides,
  };
}

/** Ids of every transaction saved so far, in the order they were saved. */
const savedIds = () =>
  putAllocatedTransactionsMock.mock.calls.flatMap(([rows]) => rows.map((r) => r.ynabTransactionId));

beforeEach(() => {
  getSettingsMock.mockResolvedValue({ accessToken: "tok", planId: "plan" });
  getAllocatedTransactionMock.mockResolvedValue(undefined);
  putAllocatedTransactionsMock.mockClear();
  getTransactionsSinceMock.mockReset();
  getRetailerForPayeeMock.mockReset();
  scrapeMatchedOrdersMock.mockReset();
  learnFromApprovalMock.mockReset();
  verifyScrapeMock.mockReset();
  distributeOrderMock.mockReset();
  // Defaults: verify passes, distribute echoes one allocation per charge.
  verifyScrapeMock.mockReturnValue({ ok: true });
  distributeOrderMock.mockImplementation(
    (order: import("@/lib/types").ScrapedOrder, charges: YnabCharge[]) => ({
      allocated: charges.map((c) =>
        allocatedTx({
          ynabTransactionId: c.ynabTransactionId,
          orderKey: `${order.retailer}:${order.orderId}`,
          date: c.date,
          amountCents: c.amountCents,
          items: order.items.map((it) => ({ ...it, allocatedCents: 0 })),
        }),
      ),
      failures: [],
    }),
  );
  // Default: every Amazon-looking payee maps to amazon/scrape.
  getRetailerForPayeeMock.mockImplementation((payee: string) =>
    /amazon/i.test(payee) ? { retailer: "amazon", strategy: "scrape" } : null,
  );
  // Like the real adapters, hand over each matched order through `onOrder`. A
  // test that needs to stop partway calls it itself and never returns.
  getAdapterMock.mockReturnValue({
    id: "amazon",
    payees: [],
    scrapeMatchedOrders: async (charges: YnabCharge[], opts?: ScrapeOptions) => {
      const scraped = await scrapeMatchedOrdersMock(charges, opts);
      for (const m of scraped.matched) await opts?.onOrder?.(m);
      return scraped;
    },
  });
});

describe("runBackfill — filtering", () => {
  it("skips unapproved transactions", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ approved: false })]);
    scrapeMatchedOrdersMock.mockResolvedValue({ matched: [], unmatched: [] });
    const result = await runBackfill({ fromDate: "2025-01-01" });
    expect(result.transactionsBackfilled).toBe(0);
    expect(result.hasUnbackfilled).toBe(false);
    expect(scrapeMatchedOrdersMock).not.toHaveBeenCalled();
  });

  it("skips uncategorized transactions", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ category_id: null })]);
    const result = await runBackfill({ fromDate: "2025-01-01" });
    expect(result.transactionsBackfilled).toBe(0);
  });

  it("skips transactions with subtransactions", async () => {
    getTransactionsSinceMock.mockResolvedValue([
      tx({ subtransactions: [{ amount: -5000, category_id: "c", memo: null }] }),
    ]);
    const result = await runBackfill({ fromDate: "2025-01-01" });
    expect(result.transactionsBackfilled).toBe(0);
  });

  it("skips refund / inflow transactions", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ amount: 5000 })]);
    const result = await runBackfill({ fromDate: "2025-01-01" });
    expect(result.transactionsBackfilled).toBe(0);
  });

  it("skips transfers (e.g. a payment to a retailer-named card)", async () => {
    getTransactionsSinceMock.mockResolvedValue([
      tx({ payee_name: "Transfer : Amazon Card", transfer_account_id: "acct-1" }),
    ]);
    const result = await runBackfill({ fromDate: "2025-01-01" });
    expect(result.hasUnbackfilled).toBe(false);
  });

  it("skips payees that don't map to a scrape-strategy retailer", async () => {
    getRetailerForPayeeMock.mockReturnValue(null);
    getTransactionsSinceMock.mockResolvedValue([tx({ payee_name: "Mystery Cafe" })]);
    const result = await runBackfill({ fromDate: "2025-01-01" });
    expect(result.transactionsBackfilled).toBe(0);
  });

  it("skips skip-strategy payees (e.g. Amazon Prime)", async () => {
    getRetailerForPayeeMock.mockReturnValue({ retailer: "amazon", strategy: "skip" });
    getTransactionsSinceMock.mockResolvedValue([tx({ payee_name: "Amazon Prime" })]);
    const result = await runBackfill({ fromDate: "2025-01-01" });
    expect(result.transactionsBackfilled).toBe(0);
  });

  it("scopes the run to the requested retailers — leaves the others' orders pending", async () => {
    getTransactionsSinceMock.mockResolvedValue([
      tx({ id: "amz-1", payee_name: "AMAZON.COM" }),
      tx({ id: "tgt-1", payee_name: "TARGET" }),
    ]);
    getRetailerForPayeeMock.mockImplementation((payee: string) => {
      if (/amazon/i.test(payee)) return { retailer: "amazon", strategy: "scrape" };
      if (/target/i.test(payee)) return { retailer: "target", strategy: "scrape" };
      return null;
    });
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: charges.map((c) => ({ order: order(), charges: [c] })),
      unmatched: [],
    }));

    await runBackfill({ fromDate: "2025-01-01", retailers: ["target"] });

    // Only Target was scraped; Amazon's pending order was left untouched.
    expect(scrapeMatchedOrdersMock).toHaveBeenCalledTimes(1);
    const [scrapedCharges] = scrapeMatchedOrdersMock.mock.calls[0]!;
    expect(scrapedCharges.map((c: YnabCharge) => c.ynabTransactionId)).toEqual(["tgt-1"]);
  });

  it("counts already-allocated eligible tx toward the cumulative total without re-scraping", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx()]);
    getAllocatedTransactionMock.mockResolvedValue({
      ynabTransactionId: "tx-1",
      items: [{ productId: "p1" }, { productId: "p2" }, { productId: "p3" }],
    });
    const result = await runBackfill({ fromDate: "2025-01-01" });
    expect(result.transactionsBackfilled).toBe(1);
    expect(result.itemsLearned).toBe(3);
    expect(result.hasUnbackfilled).toBe(false);
    expect(scrapeMatchedOrdersMock).not.toHaveBeenCalled();
  });

});

describe("runBackfill — idempotency via AllocatedTransaction", () => {
  it("writes an AllocatedTransaction for each successfully-processed order", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: charges.map((c) => ({ order: order(), charges: [c] })),
      unmatched: [],
    }));
    // Each order is learned, then marked processed, before the next one.
    const savedWhenLearning: number[] = [];
    learnFromApprovalMock.mockImplementation(async () => {
      savedWhenLearning.push(savedIds().length);
    });

    await runBackfill({ fromDate: "2025-01-01" });

    expect(savedIds()).toEqual(["tx-1", "tx-2"]);
    expect(savedWhenLearning).toEqual([0, 1]);
  });

  it("does NOT persist for adapter-unmatched charges (so they retry next run)", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: [{ order: order(), charges: [charges[0]] }],
      unmatched: [{ charge: charges[1], reason: "no match" }],
    }));

    await runBackfill({ fromDate: "2025-01-01" });

    expect(savedIds()).toEqual(["tx-1"]);
  });

  it("does NOT persist ambiguous (multi-charge) orders — accepts the cheap retry", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: [{ order: order(), charges }],
      unmatched: [],
    }));

    await runBackfill({ fromDate: "2025-01-01" });

    expect(putAllocatedTransactionsMock).not.toHaveBeenCalled();
    expect(learnFromApprovalMock).not.toHaveBeenCalled();
  });

  it("skips orders whose scrape doesn't verify (and doesn't persist them)", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" })]);
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: [{ order: order(), charges: [charges[0]] }],
      unmatched: [],
    }));
    verifyScrapeMock.mockReturnValue({ ok: false, message: "subtotal mismatch" });

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result.transactionsBackfilled).toBe(0);
    expect(putAllocatedTransactionsMock).not.toHaveBeenCalled();
    expect(learnFromApprovalMock).not.toHaveBeenCalled();
  });

  it("does not persist when the adapter throws", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx()]);
    scrapeMatchedOrdersMock.mockRejectedValue(new Error("boom"));

    await runBackfill({ fromDate: "2025-01-01" });

    expect(putAllocatedTransactionsMock).not.toHaveBeenCalled();
  });
});

describe("runBackfill — happy path", () => {
  it("scrapes per retailer and feeds matched items to learnFromApproval", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: charges.map((c) => ({ order: order({ orderId: `o-${c.ynabTransactionId}` }), charges: [c] })),
      unmatched: [],
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result.transactionsBackfilled).toBe(2);
    expect(result.itemsLearned).toBe(4);
    expect(result.hasUnbackfilled).toBe(false);
    expect(result.failed).toBe(0);
    expect(learnFromApprovalMock).toHaveBeenCalledTimes(2); // once per order
    for (const [planIdArg, retailerArg, entriesArg] of learnFromApprovalMock.mock.calls) {
      expect(planIdArg).toBe("plan");
      expect(retailerArg).toBe("amazon");
      expect(entriesArg).toHaveLength(2);
      expect(entriesArg.every((e: { categoryId: string }) => e.categoryId === "cat-groceries")).toBe(true);
    }
  });

  it("flags hasUnbackfilled when the adapter couldn't match every charge", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: [{ order: order(), charges: [charges[0]] }],
      unmatched: [{ charge: charges[1], reason: "no match" }],
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result.transactionsBackfilled).toBe(1);
    expect(result.hasUnbackfilled).toBe(true);
    expect(result.itemsLearned).toBe(2);
  });

  it("counts multi-charge orders as unbackfilled (ambiguous category)", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: [{ order: order(), charges }],
      unmatched: [],
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result.transactionsBackfilled).toBe(0);
    expect(result.hasUnbackfilled).toBe(true);
    expect(result.itemsLearned).toBe(0);
    expect(learnFromApprovalMock).not.toHaveBeenCalled();
  });

  it("returns cumulative numbers spanning pre-existing allocations and this run's new matches", async () => {
    // tx-1 already has an allocation from a prior run (3 items).
    // tx-2 is pending and gets matched this run (2 items from the default order()).
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    getAllocatedTransactionMock.mockImplementation(async (id: string) =>
      id === "tx-1"
        ? { ynabTransactionId: "tx-1", items: [{ productId: "p1" }, { productId: "p2" }, { productId: "p3" }] }
        : undefined,
    );
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: charges.map((c) => ({ order: order(), charges: [c] })),
      unmatched: [],
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result.transactionsBackfilled).toBe(2); // 1 pre-existing + 1 new
    expect(result.itemsLearned).toBe(5); // 3 pre-existing + 2 new
    expect(result.hasUnbackfilled).toBe(false);
  });

  it("does not call learnFromApproval when no entries were produced", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx()]);
    scrapeMatchedOrdersMock.mockResolvedValue({
      matched: [],
      unmatched: [
        { charge: { ynabTransactionId: "tx-1", date: "2026-04-01", amountCents: 10000, payeeName: "AMAZON.COM", isRefund: false }, reason: "no match" },
      ],
    });

    await runBackfill({ fromDate: "2025-01-01" });
    expect(learnFromApprovalMock).not.toHaveBeenCalled();
  });
});

describe("runBackfill — per-retailer breakdown", () => {
  it("reports matched per retailer", async () => {
    getTransactionsSinceMock.mockResolvedValue([
      tx({ id: "amz-1", payee_name: "AMAZON.COM" }),
      tx({ id: "amz-2", payee_name: "AMAZON.COM" }),
      tx({ id: "tgt-1", payee_name: "TARGET" }),
    ]);
    getRetailerForPayeeMock.mockImplementation((payee: string) => {
      if (/amazon/i.test(payee)) return { retailer: "amazon", strategy: "scrape" };
      if (/target/i.test(payee)) return { retailer: "target", strategy: "scrape" };
      return null;
    });
    // Match only the first charge of each retailer group; the rest stay unmatched.
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: [{ order: order(), charges: [charges[0]] }],
      unmatched: charges.slice(1).map((c) => ({ charge: c, reason: "no match" })),
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    const byR = Object.fromEntries(result.byRetailer.map((r) => [r.retailer, r]));
    expect(byR.amazon).toMatchObject({ matched: 1 });
    expect(byR.target).toMatchObject({ matched: 1 });
  });

  it("folds a retailer's pre-existing allocations into its byRetailer matched count", async () => {
    // amz-1 was allocated on a prior run; amz-2 matches this run → amazon's
    // per-retailer count is cumulative (1 already + 1 new = 2).
    getTransactionsSinceMock.mockResolvedValue([
      tx({ id: "amz-1", payee_name: "AMAZON.COM" }),
      tx({ id: "amz-2", payee_name: "AMAZON.COM" }),
    ]);
    getAllocatedTransactionMock.mockImplementation(async (id: string) =>
      id === "amz-1" ? { ynabTransactionId: "amz-1", items: [{ productId: "p1" }] } : undefined,
    );
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: charges.map((c) => ({ order: order(), charges: [c] })),
      unmatched: [],
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    const byR = Object.fromEntries(result.byRetailer.map((r) => [r.retailer, r]));
    expect(byR.amazon).toMatchObject({ matched: 2 });
  });

  it("propagates a retailer sign-in wall to byRetailer (so the card prompts to sign in, not 'won't match')", async () => {
    getTransactionsSinceMock.mockResolvedValue([
      tx({ id: "tgt-1", payee_name: "TARGET" }),
      tx({ id: "tgt-2", payee_name: "TARGET" }),
    ]);
    getRetailerForPayeeMock.mockImplementation((payee: string) =>
      /target/i.test(payee) ? { retailer: "target", strategy: "scrape" } : null,
    );
    scrapeMatchedOrdersMock.mockResolvedValue({
      matched: [],
      unmatched: [],
      blocked: { reason: "signed_out", charges: [] },
    });

    const result = await runBackfill({ fromDate: "2025-01-01" });

    const target = result.byRetailer.find((r) => r.retailer === "target");
    expect(target).toMatchObject({ matched: 0, blocked: "signed_out" });
  });

  it("propagates a step-up block's gated URL to byRetailer (so 'Open' lands on the challenge page)", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tgt-1", payee_name: "TARGET" })]);
    getRetailerForPayeeMock.mockImplementation((payee: string) =>
      /target/i.test(payee) ? { retailer: "target", strategy: "scrape" } : null,
    );
    const gatedUrl = "https://www.target.com/orders/123/invoices";
    scrapeMatchedOrdersMock.mockResolvedValue({
      matched: [],
      unmatched: [],
      blocked: { reason: "step_up", charges: [], url: gatedUrl },
    });

    const result = await runBackfill({ fromDate: "2025-01-01" });

    const target = result.byRetailer.find((r) => r.retailer === "target");
    expect(target).toMatchObject({ blocked: "step_up", blockedUrl: gatedUrl });
  });

  it("folds pre-existing allocations into a retailer's cumulative matched", async () => {
    getTransactionsSinceMock.mockResolvedValue([
      tx({ id: "amz-1", payee_name: "AMAZON.COM" }),
      tx({ id: "amz-2", payee_name: "AMAZON.COM" }),
    ]);
    getAllocatedTransactionMock.mockImplementation(async (id: string) =>
      id === "amz-1" ? { ynabTransactionId: "amz-1", items: [{ productId: "p1" }] } : undefined,
    );
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: charges.map((c) => ({ order: order(), charges: [c] })),
      unmatched: [],
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    const amazon = result.byRetailer.find((r) => r.retailer === "amazon");
    expect(amazon).toMatchObject({ matched: 2 }); // 1 pre-existing + 1 new
  });
});

describe("runBackfill — failure handling", () => {
  it("counts the retailer batch as failed when the adapter throws", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockRejectedValue(new Error("boom"));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result.failed).toBe(2);
    expect(result.transactionsBackfilled).toBe(0);
    expect(result.itemsLearned).toBe(0);
  });

  it("counts a charge the adapter couldn't read as failed, not unmatched", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: [{ order: order(), charges: [charges[0]] }],
      unmatched: [{ charge: charges[1], reason: READ_FAILED_REASON }],
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result.failed).toBe(1);
    expect(result.transactionsBackfilled).toBe(1);
    expect(result.hasUnbackfilled).toBe(true);
  });

  it("throws if YNAB credentials are missing", async () => {
    getSettingsMock.mockResolvedValueOnce({ accessToken: null, planId: null });
    await expect(runBackfill({ fromDate: "2025-01-01" })).rejects.toThrow("Not connected to YNAB");
  });
});

describe("runBackfill — abort", () => {
  it("halts before fetching if signal is already aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    getTransactionsSinceMock.mockResolvedValue([]);
    await expect(runBackfill({ fromDate: "2025-01-01", signal: ctrl.signal })).rejects.toThrow("aborted");
    expect(scrapeMatchedOrdersMock).not.toHaveBeenCalled();
  });

  it("still saves the final order when cancel landed while it was being read", async () => {
    // The adapter doesn't see the abort (cancel came in after its last signal
    // check, mid-final-scrape), so it hands the order over and returns normally.
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" })]);
    const ctrl = new AbortController();
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => {
      ctrl.abort();
      return { matched: [{ order: order(), charges: [charges[0]] }], unmatched: [] };
    });

    await expect(runBackfill({ fromDate: "2025-01-01", signal: ctrl.signal })).rejects.toThrow("aborted");
    expect(savedIds()).toEqual(["tx-1"]);
  });

  it("passes signal to the adapter and propagates a mid-scrape abort", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" })]);
    const ctrl = new AbortController();
    scrapeMatchedOrdersMock.mockImplementation(
      async (_charges: YnabCharge[], opts?: { signal?: AbortSignal }) => {
        ctrl.abort();
        opts?.signal?.throwIfAborted();
        return { matched: [], unmatched: [] }; // not reached
      },
    );

    await expect(runBackfill({ fromDate: "2025-01-01", signal: ctrl.signal })).rejects.toThrow();
    expect(learnFromApprovalMock).not.toHaveBeenCalled();
  });

  it("halts between retailers when signal aborts mid-run", async () => {
    getTransactionsSinceMock.mockResolvedValue([
      tx({ id: "tx-amz", payee_name: "AMAZON.COM" }),
      tx({ id: "tx-wm", payee_name: "WALMART.COM" }),
    ]);
    getRetailerForPayeeMock.mockImplementation((payee: string) => {
      if (/amazon/i.test(payee)) return { retailer: "amazon", strategy: "scrape" };
      if (/walmart/i.test(payee)) return { retailer: "walmart", strategy: "scrape" };
      return null;
    });
    const ctrl = new AbortController();
    scrapeMatchedOrdersMock.mockImplementationOnce(async (charges: YnabCharge[]) => {
      ctrl.abort();
      return { matched: [{ order: order(), charges: [charges[0]] }], unmatched: [] };
    });

    await expect(runBackfill({ fromDate: "2025-01-01", signal: ctrl.signal })).rejects.toThrow("aborted");
    expect(scrapeMatchedOrdersMock).toHaveBeenCalledTimes(1);
  });
});

describe("runBackfill — progress events", () => {
  it("emits a 'preparing' event before any scraping happens", async () => {
    getTransactionsSinceMock.mockResolvedValue([]);
    const events: import("@/lib/types").BackfillProgress[] = [];
    await runBackfill({
      fromDate: "2025-01-01",
      onProgress: (e) => events.push(e),
    });
    expect(events).toEqual([{ status: "preparing" }]);
  });

  it("resets to a 'listing' event for the retailer before the adapter runs, then forwards its phase events with the retailer attached", async () => {
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1" }), tx({ id: "tx-2" })]);
    scrapeMatchedOrdersMock.mockImplementation(
      async (
        charges: YnabCharge[],
        opts?: { onScrapeProgress?: (e: import("@/lib/types").ScrapeProgress) => void },
      ) => {
        opts?.onScrapeProgress?.({ phase: "listing", count: 1 });
        opts?.onScrapeProgress?.({ phase: "scraping", index: 1, total: 2 });
        opts?.onScrapeProgress?.({ phase: "scraping", index: 2, total: 2 });
        return {
          matched: charges.map((c) => ({ order: order(), charges: [c] })),
          unmatched: [],
        };
      },
    );

    const events: import("@/lib/types").BackfillProgress[] = [];
    await runBackfill({
      fromDate: "2025-01-01",
      onProgress: (e) => events.push(e),
    });

    expect(events).toEqual([
      { status: "preparing" },
      // The per-retailer reset, emitted up front before the adapter walks its
      // list — so the prior retailer's "Learning N of N" can't linger.
      { status: "listing", retailer: "amazon", count: 0 },
      { status: "listing", retailer: "amazon", count: 1 },
      { status: "scraping", retailer: "amazon", index: 1, total: 2 },
      { status: "scraping", retailer: "amazon", index: 2, total: 2 },
    ]);
  });

  it("forwards the adapter's 'matching' phase events with the retailer attached", async () => {
    getRetailerForPayeeMock.mockImplementation((payee: string) =>
      /target/i.test(payee) ? { retailer: "target", strategy: "scrape" } : null,
    );
    getTransactionsSinceMock.mockResolvedValue([tx({ id: "tx-1", payee_name: "TARGET" })]);
    scrapeMatchedOrdersMock.mockImplementation(
      async (
        charges: YnabCharge[],
        opts?: { onScrapeProgress?: (e: import("@/lib/types").ScrapeProgress) => void },
      ) => {
        opts?.onScrapeProgress?.({ phase: "matching", count: 1 });
        return {
          matched: charges.map((c) => ({ order: order({ retailer: "target" }), charges: [c] })),
          unmatched: [],
        };
      },
    );

    const events: import("@/lib/types").BackfillProgress[] = [];
    await runBackfill({
      fromDate: "2025-01-01",
      onProgress: (e) => events.push(e),
    });

    expect(events).toContainEqual({ status: "matching", retailer: "target", count: 1 });
  });
});

describe("runBackfill — saves each order as it is read", () => {
  /** An adapter that reads its charges one order each, then does `after(n)`
   *  once `n` have been handed over. */
  function readOneByOne(after: (read: number, opts: ScrapeOptions) => void) {
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[], opts: ScrapeOptions) => {
      for (const [i, c] of charges.entries()) {
        await opts.onOrder?.({ order: order({ orderId: `o-${c.ynabTransactionId}` }), charges: [c] });
        after(i + 1, opts);
      }
      return { matched: [], unmatched: [] };
    });
  }

  beforeEach(() => {
    getTransactionsSinceMock.mockResolvedValue(["tx-1", "tx-2", "tx-3", "tx-4"].map((id) => tx({ id })));
  });

  it("keeps the orders read before a cancel, and the next run skips them", async () => {
    const ctrl = new AbortController();
    readOneByOne((read, opts) => {
      if (read === 3) ctrl.abort();
      opts.signal?.throwIfAborted();
    });

    await expect(runBackfill({ fromDate: "2025-01-01", signal: ctrl.signal })).rejects.toThrow("aborted");
    expect(savedIds()).toEqual(["tx-1", "tx-2", "tx-3"]);
    expect(learnFromApprovalMock).toHaveBeenCalledTimes(3);

    // Rerun against what the first run stored.
    const stored = new Map(
      putAllocatedTransactionsMock.mock.calls.flatMap(([rows]) => rows.map((r) => [r.ynabTransactionId, r])),
    );
    getAllocatedTransactionMock.mockImplementation(async (id: string) => stored.get(id));
    readOneByOne(() => {});
    const result = await runBackfill({ fromDate: "2025-01-01" });

    const [rerunCharges] = scrapeMatchedOrdersMock.mock.calls[1]!;
    expect(rerunCharges.map((c: YnabCharge) => c.ynabTransactionId)).toEqual(["tx-4"]);
    expect(result).toMatchObject({ transactionsBackfilled: 4, itemsLearned: 8, hasUnbackfilled: false });
  });

  it("counts the saved orders, and fails only the rest, when the walk throws partway", async () => {
    readOneByOne((read) => {
      if (read === 3) throw new Error("tab closed");
    });

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(savedIds()).toEqual(["tx-1", "tx-2", "tx-3"]);
    expect(result).toMatchObject({
      transactionsBackfilled: 3,
      itemsLearned: 6,
      failed: 1,
      hasUnbackfilled: true,
      byRetailer: [{ retailer: "amazon", matched: 3, failed: 1 }],
    });
  });

  it("doesn't count an order that was read but skipped as failed when the walk throws later", async () => {
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[], opts: ScrapeOptions) => {
      await opts.onOrder?.({ order: order(), charges: charges.slice(0, 2) }); // ambiguous
      await opts.onOrder?.({ order: order(), charges: [charges[2]!] });
      throw new Error("tab closed");
    });

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result).toMatchObject({ transactionsBackfilled: 1, failed: 1 });
  });

  it("counts an order as failed, not saved, when saving it throws", async () => {
    readOneByOne(() => {});
    putAllocatedTransactionsMock.mockImplementationOnce(async () => {});
    putAllocatedTransactionsMock.mockImplementationOnce(async () => {
      throw new Error("quota exceeded");
    });

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(result).toMatchObject({ transactionsBackfilled: 1, itemsLearned: 2, failed: 3 });
  });

  it("keeps the orders read before a sign-in wall", async () => {
    scrapeMatchedOrdersMock.mockImplementation(async (charges: YnabCharge[]) => ({
      matched: [{ order: order(), charges: [charges[0]] }],
      unmatched: [],
      blocked: { reason: "signed_out", charges: charges.slice(1) },
    }));

    const result = await runBackfill({ fromDate: "2025-01-01" });

    expect(savedIds()).toEqual(["tx-1"]);
    expect(result).toMatchObject({
      transactionsBackfilled: 1,
      failed: 0,
      byRetailer: [{ retailer: "amazon", matched: 1, blocked: "signed_out" }],
    });
  });

  it("learns each order as of its transaction's date", async () => {
    getTransactionsSinceMock.mockResolvedValue([
      tx({ id: "tx-1", date: "2026-04-01" }),
      tx({ id: "tx-2", date: "2025-09-15" }),
    ]);
    readOneByOne(() => {});

    await runBackfill({ fromDate: "2025-01-01" });

    expect(learnFromApprovalMock.mock.calls.map((args) => args[3])).toEqual(["2026-04-01", "2025-09-15"]);
  });

  it("learns against the plan the run started on, even if the plan changes mid-run", async () => {
    readOneByOne((read) => {
      if (read === 1) getSettingsMock.mockResolvedValue({ accessToken: "tok", planId: "other-plan" });
    });

    await runBackfill({ fromDate: "2025-01-01" });

    expect(learnFromApprovalMock.mock.calls.map(([planId]) => planId)).toEqual(["plan", "plan", "plan", "plan"]);
  });
});
