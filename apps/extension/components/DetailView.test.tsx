// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import DetailView from "./DetailView";
import type { ApprovalItem, ClassifiedItem, QueueEntry } from "@/lib/types";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

function item(over: Partial<ClassifiedItem> = {}): ClassifiedItem {
  return {
    productId: "A",
    title: "Batteries",
    imageUrl: "",
    unitPriceCents: 1000,
    quantity: 1,
    refundedAmountCents: 0,
    allocatedCents: 1000,
    suggestedCategoryId: "cat-household",
    classificationSource: "product_cache",
    ...over,
  };
}

function entry(classifiedItems: ClassifiedItem[]): QueueEntry {
  const amountCents = classifiedItems.reduce((sum, it) => sum + it.allocatedCents, 0);
  return {
    ynabTransaction: {
      id: "tx-1",
      date: "2026-04-01",
      amount: amountCents * -10,
      payee_name: "AMAZON.COM",
      category_id: null,
      category_name: null,
      approved: false,
      subtransactions: [],
    },
    retailer: "amazon",
    matchStatus: {
      status: "matched",
      order: {
        ynabTransactionId: "tx-1",
        orderKey: "amazon:O1",
        retailer: "amazon",
        date: "2026-04-01",
        amountCents,
        isRefund: false,
        items: classifiedItems,
      },
      classifiedItems,
    },
  };
}

type OnApprove = (ynabTransactionId: string, items: ApprovalItem[]) => Promise<void>;

/** Render the detail screen; `approve` clicks its Approve button. */
function render(items: ClassifiedItem[], onApprove: OnApprove) {
  const container = document.createElement("div");
  act(() => {
    createRoot(container).render(
      <DetailView
        entry={entry(items)}
        categories={[]}
        hasNext={false}
        onBack={() => {}}
        onApprove={onApprove}
      />,
    );
  });
  const approve = () =>
    act(async () => {
      [...container.querySelectorAll("button")].find((b) => /approve/i.test(b.textContent!))!.click();
    });
  return { container, approve };
}

describe("DetailView — approve", () => {
  it("sends each line's own category when a product is on two lines", async () => {
    const consoleError = vi.spyOn(console, "error");
    const onApprove = vi.fn<OnApprove>(async () => {});
    const { approve } = render(
      [item({ suggestedCategoryId: "cat-gifts" }), item({ suggestedCategoryId: "cat-household" })],
      onApprove,
    );

    await approve();

    expect(onApprove).toHaveBeenCalledWith("tx-1", [
      { productId: "A", categoryId: "cat-gifts" },
      { productId: "A", categoryId: "cat-household" },
    ]);
    // React warns when two cards share a key.
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("shows why an approval failed", async () => {
    const { container, approve } = render([item()], async () => {
      throw new Error("Couldn't refresh your YNAB connection. Try again in a few minutes.");
    });

    await approve();

    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/try again/i);
  });
});
