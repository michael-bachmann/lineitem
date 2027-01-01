import { beforeEach, describe, expect, it, vi } from "vitest";

const { embedBatchMock } = vi.hoisted(() => ({
  embedBatchMock: vi.fn(async (texts: string[]) => {
    return texts.map((_, i) => {
      const v = new Float32Array(384);
      v[i % 384] = 1;
      return v;
    });
  }),
}));

vi.mock("@/background/embedder", () => ({
  embedBatch: embedBatchMock,
  embed: vi.fn(),
  ensureModelLoaded: vi.fn(async () => {}),
}));

// Mock the YNAB update so approveTransaction's external call is a no-op:
vi.mock("@/lib/ynab", () => ({
  updateTransaction: vi.fn(async () => ({ ok: true })),
  getDefaultPlan: vi.fn(),
  getCategories: vi.fn(),
}));

// Mock settings to bypass the "Not connected" guard:
vi.mock("@/lib/settings", () => ({
  getSettings: vi.fn(async () => ({
    accessToken: "fake-token",
    planId: "fake-plan",
    planName: null,
  })),
}));

// In-memory mock of the db layer:
const learnedStore = new Map<string, import("@/lib/types").LearnedProduct>();
const embeddingStore = new Map<string, import("@/lib/types").ProductEmbedding>();
const allocatedStore = new Map<string, import("@/lib/types").AllocatedTransaction>();

vi.mock("@/lib/db", () => ({
  learnedKey: (planId: string, retailer: string, productId: string) =>
    `${planId}:${retailer}:${productId}`,
  getLearnedProduct: vi.fn(async (id: string) => learnedStore.get(id)),
  putLearnedProduct: vi.fn(async (r: import("@/lib/types").LearnedProduct) => {
    learnedStore.set(r.id, r);
  }),
  getAllProductEmbeddings: vi.fn(async (planId: string) =>
    [...embeddingStore.values()].filter((r) => r.planId === planId),
  ),
  putProductEmbedding: vi.fn(async (r: import("@/lib/types").ProductEmbedding) => {
    embeddingStore.set(r.id, r);
  }),
  deleteProductEmbedding: vi.fn(async (id: string) => {
    embeddingStore.delete(id);
  }),
  getAllocatedTransaction: vi.fn(async (id: string) => allocatedStore.get(id)),
}));

import { approveBatch, approveTransaction, buildSubtransactions, learnFromApproval } from "./approval";
import { getAllocatedTransaction } from "@/lib/db";
import { updateTransaction } from "@/lib/ynab";
import type { AllocatedTransaction, ApprovalItem } from "@/lib/types";

beforeEach(() => {
  learnedStore.clear();
  embeddingStore.clear();
  allocatedStore.clear();
  embedBatchMock.mockClear();
});

function makeTx(overrides: Partial<AllocatedTransaction> = {}): AllocatedTransaction {
  return {
    ynabTransactionId: "txn-1",
    orderKey: "amazon:111-2222222-3333333",
    retailer: "amazon",
    date: "2026-05-20",
    amountCents: 10000,
    isRefund: false,
    items: [],
    ...overrides,
  };
}

describe("buildSubtransactions", () => {
  it("emits one subtransaction per category, summing amounts within a group", () => {
    const tx = makeTx({
      amountCents: 5000,
      items: [
        { productId: "A", title: "Apple", imageUrl: "", unitPriceCents: 1000, quantity: 1, refundedAmountCents: 0, allocatedCents: 1000 },
        { productId: "B", title: "Bread", imageUrl: "", unitPriceCents: 2000, quantity: 1, refundedAmountCents: 0, allocatedCents: 2000 },
        { productId: "C", title: "Wine",  imageUrl: "", unitPriceCents: 2000, quantity: 1, refundedAmountCents: 0, allocatedCents: 2000 },
      ],
    });
    const choices: ApprovalItem[] = [
      { productId: "A", categoryId: "cat-groceries" },
      { productId: "B", categoryId: "cat-groceries" },
      { productId: "C", categoryId: "cat-alcohol" },
    ];

    const result = buildSubtransactions(tx, choices);

    expect(result).toHaveLength(2);
    const groceries = result.find((r) => r.category_id === "cat-groceries");
    const alcohol = result.find((r) => r.category_id === "cat-alcohol");
    expect(groceries).toEqual({
      amount: -30000,
      category_id: "cat-groceries",
      memo: "Apple, Bread",
    });
    expect(alcohol).toEqual({
      amount: -20000,
      category_id: "cat-alcohol",
      memo: "Wine",
    });
  });

  it("uses positive amounts for refunds", () => {
    const tx = makeTx({
      isRefund: true,
      items: [
        { productId: "A", title: "Apple", imageUrl: "", unitPriceCents: 500, quantity: 1, refundedAmountCents: 0, allocatedCents: 500 },
      ],
    });
    const result = buildSubtransactions(tx, [
      { productId: "A", categoryId: "cat-groceries" },
    ]);
    expect(result).toEqual([
      { amount: 5000, category_id: "cat-groceries", memo: "Apple" },
    ]);
  });

  it("emits '+N more' suffix when a group has more than 3 items", () => {
    const items = ["Apple", "Bread", "Carrots", "Donut", "Egg"].map((title, i) => ({
      productId: `P${i}`,
      title,
      imageUrl: "",
      unitPriceCents: 100,
      quantity: 1,
      refundedAmountCents: 0,
      allocatedCents: 100,
    }));
    const tx = makeTx({ items });
    const choices: ApprovalItem[] = items.map((it) => ({
      productId: it.productId,
      categoryId: "cat-groceries",
    }));

    const sub = buildSubtransactions(tx, choices)[0]!;
    expect(sub.memo).toBe("Apple, Bread, Carrots +2 more");
  });

  it("truncates memo to YNAB's 200-character limit", () => {
    const longTitle = "X".repeat(120);
    const items = [longTitle, longTitle, longTitle, "extra1", "extra2"].map((title, i) => ({
      productId: `P${i}`,
      title,
      imageUrl: "",
      unitPriceCents: 100,
      quantity: 1,
      refundedAmountCents: 0,
      allocatedCents: 100,
    }));
    const tx = makeTx({ items });
    const choices: ApprovalItem[] = items.map((it) => ({
      productId: it.productId,
      categoryId: "cat-groceries",
    }));

    const sub = buildSubtransactions(tx, choices)[0]!;
    expect(sub.memo!.length).toBeLessThanOrEqual(200);
    expect(sub.memo!.endsWith("+2 more")).toBe(true);
  });

  it("shortens a title over 40 chars at the nearest word boundary", () => {
    const tx = makeTx({
      items: [
        {
          productId: "A",
          title: "Bounty Paper Towels 12 Family Rolls Absorbent White",
          imageUrl: "",
          unitPriceCents: 100,
          quantity: 1,
          refundedAmountCents: 0,
          allocatedCents: 100,
        },
      ],
    });

    const sub = buildSubtransactions(tx, [{ productId: "A", categoryId: "cat-groceries" }])[0]!;
    expect(sub.memo).toBe("Bounty Paper Towels 12 Family Rolls…");
  });

  it("hard-cuts a title with no word boundary before the limit", () => {
    const tx = makeTx({
      items: [
        {
          productId: "A",
          title: "X".repeat(50),
          imageUrl: "",
          unitPriceCents: 100,
          quantity: 1,
          refundedAmountCents: 0,
          allocatedCents: 100,
        },
      ],
    });

    const sub = buildSubtransactions(tx, [{ productId: "A", categoryId: "cat-groceries" }])[0]!;
    expect(sub.memo).toBe("X".repeat(40) + "…");
  });
});

describe("approveTransaction — memo", () => {
  it("writes an item-list memo even when every item shares one category (no subtransactions)", async () => {
    const tx: AllocatedTransaction = {
      ynabTransactionId: "txn-solo",
      orderKey: "amazon:O-solo",
      retailer: "amazon",
      date: "2026-05-20",
      amountCents: 3000,
      isRefund: false,
      items: [
        { productId: "A", title: "Apple", imageUrl: "", unitPriceCents: 1500, quantity: 1, refundedAmountCents: 0, allocatedCents: 1500 },
        { productId: "B", title: "Bread", imageUrl: "", unitPriceCents: 1500, quantity: 1, refundedAmountCents: 0, allocatedCents: 1500 },
      ],
    };
    allocatedStore.set("txn-solo", tx);

    await approveTransaction("txn-solo", [
      { productId: "A", categoryId: "cat-groceries" },
      { productId: "B", categoryId: "cat-groceries" },
    ]);

    expect(updateTransaction).toHaveBeenCalledWith("fake-plan", "txn-solo", {
      category_id: "cat-groceries",
      approved: true,
      memo: "Apple, Bread",
    });
  });
});

describe("learnFromApproval writes both stores", () => {
  it("writes a LearnedProduct cache row and a ProductEmbedding pool row per item", async () => {
    const tx: AllocatedTransaction = {
      ynabTransactionId: "txn-1", orderKey: "amazon:O1", retailer: "amazon",
      date: "2026-05-20", amountCents: 5000, isRefund: false,
      items: [
        { productId: "A", title: "Paper towels", imageUrl: "", unitPriceCents: 2500, quantity: 1, refundedAmountCents: 0, allocatedCents: 2500 },
        { productId: "B", title: "Trash bags",  imageUrl: "", unitPriceCents: 2500, quantity: 1, refundedAmountCents: 0, allocatedCents: 2500 },
      ],
    };
    allocatedStore.set("txn-1", tx);

    const choices: ApprovalItem[] = [
      { productId: "A", categoryId: "cat-household" },
      { productId: "B", categoryId: "cat-household" },
    ];
    const result = await approveTransaction("txn-1", choices);
    expect(result).toEqual({ ok: true });

    expect(embedBatchMock).toHaveBeenCalledWith(["Paper towels", "Trash bags"]);

    // Cache rows: id + planId + categoryId, keyed under the connected plan.
    expect(learnedStore.get("fake-plan:amazon:A")).toEqual({
      id: "fake-plan:amazon:A",
      planId: "fake-plan",
      categoryId: "cat-household",
    });
    expect(learnedStore.get("fake-plan:amazon:B")).toEqual({
      id: "fake-plan:amazon:B",
      planId: "fake-plan",
      categoryId: "cat-household",
    });

    // Embedding rows: id, planId, categoryId, title, embedding, lastSeen.
    const embA = embeddingStore.get("fake-plan:amazon:A");
    expect(embA).toMatchObject({
      id: "fake-plan:amazon:A",
      planId: "fake-plan",
      categoryId: "cat-household",
      title: "Paper towels",
    });
    expect(embA?.embedding).toBeInstanceOf(Float32Array);
    expect(embA?.embedding.length).toBe(384);
    expect(embA?.lastSeen).toEqual(expect.any(String));
  });

  it("still writes the cache row when embedBatch throws; skips the embedding row", async () => {
    embedBatchMock.mockRejectedValueOnce(new Error("model not ready"));

    const tx: AllocatedTransaction = {
      ynabTransactionId: "txn-2", orderKey: "amazon:O2", retailer: "amazon",
      date: "2026-05-20", amountCents: 1000, isRefund: false,
      items: [
        { productId: "X", title: "Lightbulb", imageUrl: "", unitPriceCents: 1000, quantity: 1, refundedAmountCents: 0, allocatedCents: 1000 },
      ],
    };
    allocatedStore.set("txn-2", tx);

    const result = await approveTransaction("txn-2", [{ productId: "X", categoryId: "cat-household" }]);
    expect(result).toEqual({ ok: true });

    expect(learnedStore.get("fake-plan:amazon:X")).toEqual({
      id: "fake-plan:amazon:X",
      planId: "fake-plan",
      categoryId: "cat-household",
    });
    expect(embeddingStore.get("fake-plan:amazon:X")).toBeUndefined();
  });

  it("overwrites the cache row when a product is re-approved with a different category", async () => {
    learnedStore.set("fake-plan:amazon:Y", {
      id: "fake-plan:amazon:Y",
      planId: "fake-plan",
      categoryId: "cat-old",
    });

    const tx: AllocatedTransaction = {
      ynabTransactionId: "txn-3", orderKey: "amazon:O3", retailer: "amazon",
      date: "2026-05-20", amountCents: 100, isRefund: false,
      items: [
        { productId: "Y", title: "Repeat", imageUrl: "", unitPriceCents: 100, quantity: 1, refundedAmountCents: 0, allocatedCents: 100 },
      ],
    };
    allocatedStore.set("txn-3", tx);

    await approveTransaction("txn-3", [{ productId: "Y", categoryId: "cat-new" }]);
    expect(learnedStore.get("fake-plan:amazon:Y")?.categoryId).toBe("cat-new");
  });

  it("loses only the failed chunk's embeddings when one chunk can't be embedded", async () => {
    // 30 entries with chunk size 25 → the first 25 fail, the last 5 don't.
    embedBatchMock.mockRejectedValueOnce(new Error("model hiccup"));
    const entries = Array.from({ length: 30 }, (_, i) => ({
      productId: `P${i}`,
      title: `Item ${i}`,
      categoryId: "cat-1",
    }));
    await learnFromApproval("fake-plan", "amazon", entries);
    expect(learnedStore.size).toBe(30);
    expect([...embeddingStore.values()].map((r) => r.title)).toEqual([
      "Item 25", "Item 26", "Item 27", "Item 28", "Item 29",
    ]);
  });

  it("evicts the oldest embedding in a category when writing would exceed cap=50 (cache rows untouched)", async () => {
    // Seed exactly 50 embeddings in cat-household with increasing lastSeen.
    // Also seed their matching cache rows.
    for (let i = 0; i < 50; i++) {
      const id = `fake-plan:amazon:seed${i}`;
      learnedStore.set(id, { id, planId: "fake-plan", categoryId: "cat-household" });
      embeddingStore.set(id, {
        id,
        planId: "fake-plan",
        categoryId: "cat-household",
        title: `seed${i}`,
        embedding: new Float32Array(384),
        lastSeen: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
      });
    }
    const tx: AllocatedTransaction = {
      ynabTransactionId: "txn-4", orderKey: "amazon:O4", retailer: "amazon",
      date: "2026-05-20", amountCents: 100, isRefund: false,
      items: [
        { productId: "NEW", title: "New thing", imageUrl: "", unitPriceCents: 100, quantity: 1, refundedAmountCents: 0, allocatedCents: 100 },
      ],
    };
    allocatedStore.set("txn-4", tx);

    await approveTransaction("txn-4", [{ productId: "NEW", categoryId: "cat-household" }]);

    // Embedding for seed0 is gone, NEW's embedding is in.
    expect(embeddingStore.get("fake-plan:amazon:seed0")).toBeUndefined();
    expect(embeddingStore.get("fake-plan:amazon:NEW")).toBeDefined();
    const embeddingsInCat = [...embeddingStore.values()].filter((r) => r.categoryId === "cat-household");
    expect(embeddingsInCat).toHaveLength(50);

    // But the cache row for seed0 survives the embedding eviction.
    expect(learnedStore.get("fake-plan:amazon:seed0")).toEqual({
      id: "fake-plan:amazon:seed0",
      planId: "fake-plan",
      categoryId: "cat-household",
    });
  });
});

describe("learnFromApproval — last-seen date", () => {
  const learn = (productId: string, lastSeen?: string, categoryId = "cat-1") =>
    learnFromApproval("fake-plan", "amazon", [{ productId, title: productId, categoryId }], lastSeen);
  const embedding = (productId: string) => embeddingStore.get(`fake-plan:amazon:${productId}`);

  it("defaults to now, and uses the given date otherwise", async () => {
    const before = new Date().toISOString();
    await learn("A");
    await learn("B", "2026-01-15");
    expect(embedding("A")!.lastSeen >= before).toBe(true);
    expect(embedding("B")!.lastSeen).toBe("2026-01-15");
  });

  it("keeps a full category's newest items when learning newest to oldest", async () => {
    // 60 items, one a day, learned in the order a retailer lists them.
    const dates = Array.from({ length: 60 }, (_, i) =>
      new Date(Date.UTC(2026, 5, 30 - i)).toISOString().slice(0, 10),
    );
    for (const date of dates) await learn(date, date);
    expect([...embeddingStore.values()].map((r) => r.title)).toEqual(dates.slice(0, 50));
  });

  it("doesn't move a product's date back when an older order has it too", async () => {
    await learn("A", "2026-06-01");
    await learn("A", "2026-01-15", "cat-2");
    // The category is still whichever was learned last.
    expect(embedding("A")).toMatchObject({ lastSeen: "2026-06-01", categoryId: "cat-2" });
    expect(learnedStore.get("fake-plan:amazon:A")!.categoryId).toBe("cat-2");
  });
});

describe("approveBatch approves a fully-categorized transaction", () => {
  it("classifies via the learned-product cache, approves, and reports no errors", async () => {
    // Seed the cache so classifyItems resolves every item to a category
    // (product_cache tier) — the happy path through the loop body.
    learnedStore.set("fake-plan:amazon:A", {
      id: "fake-plan:amazon:A",
      planId: "fake-plan",
      categoryId: "cat-household",
    });
    learnedStore.set("fake-plan:amazon:B", {
      id: "fake-plan:amazon:B",
      planId: "fake-plan",
      categoryId: "cat-household",
    });

    const tx: AllocatedTransaction = {
      ynabTransactionId: "txn-batch-ok", orderKey: "amazon:OB", retailer: "amazon",
      date: "2026-05-20", amountCents: 5000, isRefund: false,
      items: [
        { productId: "A", title: "Paper towels", imageUrl: "", unitPriceCents: 2500, quantity: 1, refundedAmountCents: 0, allocatedCents: 2500 },
        { productId: "B", title: "Trash bags", imageUrl: "", unitPriceCents: 2500, quantity: 1, refundedAmountCents: 0, allocatedCents: 2500 },
      ],
    };
    allocatedStore.set("txn-batch-ok", tx);

    const result = await approveBatch(["txn-batch-ok"]);

    expect(result).toEqual({ ok: true, approvedIds: ["txn-batch-ok"], errors: [] });
    // The approval ran end-to-end: items were learned back into the cache.
    expect(learnedStore.get("fake-plan:amazon:A")).toEqual({
      id: "fake-plan:amazon:A",
      planId: "fake-plan",
      categoryId: "cat-household",
    });
  });

  it("surfaces an approveTransaction error (e.g. YNAB write failure) as that tx's entry", async () => {
    learnedStore.set("fake-plan:amazon:A", {
      id: "fake-plan:amazon:A",
      planId: "fake-plan",
      categoryId: "cat-household",
    });
    vi.mocked(updateTransaction).mockRejectedValueOnce(new Error("YNAB API 500"));

    const tx: AllocatedTransaction = {
      ynabTransactionId: "txn-write-fail", orderKey: "amazon:OW", retailer: "amazon",
      date: "2026-05-20", amountCents: 2500, isRefund: false,
      items: [
        { productId: "A", title: "Paper towels", imageUrl: "", unitPriceCents: 2500, quantity: 1, refundedAmountCents: 0, allocatedCents: 2500 },
      ],
    };
    allocatedStore.set("txn-write-fail", tx);

    const result = await approveBatch(["txn-write-fail"]);

    expect(result).toEqual({ ok: true, approvedIds: [], errors: ["txn-write-fail: YNAB API 500"] });
  });

  it("skips and reports a transaction with an uncategorizable item", async () => {
    // No cache row for productId "Z" and embeddings return nothing, so it stays
    // uncategorized — the whole tx is skipped rather than partially approved.
    const tx: AllocatedTransaction = {
      ynabTransactionId: "txn-uncat", orderKey: "amazon:OU", retailer: "amazon",
      date: "2026-05-20", amountCents: 1000, isRefund: false,
      items: [
        { productId: "Z", title: "Mystery item", imageUrl: "", unitPriceCents: 1000, quantity: 1, refundedAmountCents: 0, allocatedCents: 1000 },
      ],
    };
    allocatedStore.set("txn-uncat", tx);

    const result = await approveBatch(["txn-uncat"]);

    expect(result).toEqual({
      ok: true,
      approvedIds: [],
      errors: ["txn-uncat: not all items have categories assigned"],
    });
  });
});

describe("approveBatch isolates per-transaction failures", () => {
  it("records a throwing transaction as its own error instead of rejecting the batch", async () => {
    // An unexpected throw (e.g. an IDB read failure) on one tx must not take down
    // the whole batch — the dispatch layer doesn't catch APPROVE_BATCH, so a
    // rejection would leave the side panel with no response at all.
    vi.mocked(getAllocatedTransaction).mockImplementationOnce(async () => {
      throw new Error("idb unavailable");
    });

    const result = await approveBatch(["txn-boom"]);

    expect(result).toEqual({ ok: true, approvedIds: [], errors: ["txn-boom: idb unavailable"] });
  });

  it("continues to later transactions after one throws", async () => {
    vi.mocked(getAllocatedTransaction)
      .mockImplementationOnce(async () => {
        throw new Error("idb unavailable");
      });

    // The second id has no allocated tx, so it surfaces the ordinary not-found
    // error — proving the loop kept going past the throw.
    const result = (await approveBatch(["txn-boom", "txn-missing"])) as {
      ok: true;
      errors: string[];
    };

    expect(result.errors).toEqual([
      "txn-boom: idb unavailable",
      "txn-missing: transaction not found",
    ]);
  });
});
