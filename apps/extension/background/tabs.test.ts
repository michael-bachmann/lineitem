import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  navigateTab,
  waitForContentReady,
  openRetailerTab,
  closeRetailerTab,
  showRetailerPage,
  awaitPageResult,
  deliverPageResult,
  clearTabPageResults,
  clearBufferedPageResult,
} from "./tabs";
import { isAmazonOrderPage } from "@/retailers/amazon/page";

/** Minimal browser.tabs mock with a controllable onUpdated event. `get` returns
 *  a STALE "complete" status to mimic Firefox reporting the previous page as
 *  loaded right after a navigation — navigateTab must not resolve on that.
 *  `sendMessage` pongs so navigateTab's readiness handshake completes. */
function makeTabsMock() {
  const updateListeners = new Set<(id: number, info: { status?: string }) => void>();
  const removeListeners = new Set<(id: number) => void>();
  return {
    update: vi.fn(async () => {}),
    get: vi.fn(async () => ({ status: "complete" })),
    sendMessage: vi.fn(async () => ({ pong: true })),
    onUpdated: {
      addListener: (f: (id: number, info: { status?: string }) => void) => updateListeners.add(f),
      removeListener: (f: (id: number, info: { status?: string }) => void) =>
        updateListeners.delete(f),
    },
    onRemoved: {
      addListener: (f: (id: number) => void) => removeListeners.add(f),
      removeListener: (f: (id: number) => void) => removeListeners.delete(f),
    },
    fireUpdated: (id: number, info: { status?: string }) =>
      updateListeners.forEach((f) => f(id, info)),
  };
}

let tabs: ReturnType<typeof makeTabsMock>;

beforeEach(() => {
  tabs = makeTabsMock();
  vi.stubGlobal("browser", { tabs });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Flush pending microtasks so any premature resolve would have settled. */
const flush = () => Promise.resolve().then(() => Promise.resolve());

describe("navigateTab", () => {
  it("does not resolve on the stale pre-navigation status; waits for the new page's complete event", async () => {
    let resolved = false;
    const p = navigateTab(7, "https://example.com/").then(() => {
      resolved = true;
    });

    await flush();
    // Even though browser.tabs.get reports "complete" (the OLD page), navigateTab
    // must still be pending — this is the Firefox regression guard. It also must
    // not consult tabs.get at all; doing so is what re-introduces the stale-read.
    expect(resolved).toBe(false);
    expect(tabs.get).not.toHaveBeenCalled();
    expect(tabs.update).toHaveBeenCalledWith(7, { url: "https://example.com/" });

    tabs.fireUpdated(7, { status: "complete" });
    await p;
    expect(resolved).toBe(true);
  });

  it("ignores complete events for other tabs", async () => {
    let resolved = false;
    const p = navigateTab(7, "https://example.com/").then(() => {
      resolved = true;
    });

    tabs.fireUpdated(99, { status: "complete" });
    tabs.fireUpdated(7, { status: "loading" });
    await flush();
    expect(resolved).toBe(false);

    tabs.fireUpdated(7, { status: "complete" });
    await p;
    expect(resolved).toBe(true);
  });

  it("does not resolve on 'complete' until the content script is ready (the handshake gates it)", async () => {
    vi.useFakeTimers();
    let ready = false;
    tabs.sendMessage = vi.fn(async () => {
      if (!ready) throw new Error("Receiving end does not exist.");
      return { pong: true };
    });

    let resolved = false;
    const p = navigateTab(7, "https://example.com/").then(() => {
      resolved = true;
    });

    // The page loaded, but the content script hasn't injected yet — navigateTab
    // must stay pending despite the "complete" event.
    tabs.fireUpdated(7, { status: "complete" });
    await vi.advanceTimersByTimeAsync(300);
    expect(resolved).toBe(false);

    // Script comes alive → the readiness poll pongs → navigateTab resolves.
    ready = true;
    await vi.advanceTimersByTimeAsync(100);
    await p;
    expect(resolved).toBe(true);
    vi.useRealTimers();
  });
});

// Never reused across tests: which tabs are in use is module-level state.
let nextTabId = 1000;

interface FakeTab {
  id: number;
  url?: string;
  pendingUrl?: string;
  status: string;
  active: boolean;
  windowId: number;
}

/** A browser whose tabs remember their URL. Navigations and new tabs finish
 *  loading at once, unless `hangs` is set (then the page never loads). */
function stubBrowserTabs(...initial: Partial<FakeTab>[]) {
  const open: FakeTab[] = initial.map((t) => ({
    id: nextTabId++, status: "complete", active: false, windowId: 1, ...t,
  }));
  const fake = {
    open,
    hangs: false,
    focusWindow: vi.fn(async () => {}),
    tabs: {
      ...makeTabsMock(),
      query: vi.fn(async ({ windowId }: { windowId?: number }) =>
        open.filter((t) => windowId === undefined || t.windowId === windowId).map((t) => ({ ...t }))),
      get: vi.fn(async (id: number) => {
        const tab = open.find((t) => t.id === id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return { ...tab };
      }),
      create: vi.fn(async ({ url, active }: { url: string; active: boolean }) => {
        const tab = { id: nextTabId++, url, active, status: fake.hangs ? "loading" : "complete", windowId: 1 };
        open.push(tab);
        return { ...tab };
      }),
      update: vi.fn(async (id: number, props: { url?: string; active?: boolean }) => {
        Object.assign(open.find((t) => t.id === id)!, props);
        if (props.url && !fake.hangs) fake.tabs.fireUpdated(id, { status: "complete" });
      }),
      remove: vi.fn(async (id: number) => {
        open.splice(open.findIndex((t) => t.id === id), 1);
      }),
    },
  };
  vi.stubGlobal("browser", { tabs: fake.tabs, windows: { update: fake.focusWindow } });
  return fake;
}

const ORDERS = "https://www.target.com/orders";
const TRANSACTIONS = "https://www.amazon.com/cpe/yourpayments/transactions";

describe("openRetailerTab", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["an Amazon checkout", "https://www.amazon.com/gp/buy/spc/handlers/display.html", TRANSACTIONS],
    ["a Target cart", "https://www.target.com/cart", ORDERS],
    ["a path that only starts like the order pages", "https://www.target.com/orders-help", ORDERS],
    ["a login page that will return to the order pages", "https://www.target.com/login?redirect=/orders/", ORDERS],
    ["the same path on another host", "https://help.target.com/orders", ORDERS],
  ])("leaves %s alone and opens its own background tab", async (_page, url, startUrl) => {
    const { open, tabs } = stubBrowserTabs({ url, active: true });
    const theirs = open[0]!.id;
    const result = await openRetailerTab(startUrl);
    expect(result).toEqual({ tabId: open[1]!.id, weOpenedTab: true });
    expect(tabs.create).toHaveBeenCalledWith({ url: startUrl, active: false });
    expect(tabs.update).not.toHaveBeenCalled();

    await closeRetailerTab(result!.tabId, true);
    expect(open.map((t) => [t.id, t.url])).toEqual([[theirs, url]]);
  });

  it("reuses a tab on a page the retailer says is one of its order pages", async () => {
    const { open } = stubBrowserTabs(
      { url: "https://www.amazon.com/gp/cart/view.html", active: true },
      { url: "https://www.amazon.com/gp/css/summary/edit.html?orderID=1" },
    );
    await expect(openRetailerTab(TRANSACTIONS, isAmazonOrderPage)).resolves.toEqual({
      tabId: open[1]!.id, weOpenedTab: false,
    });
  });

  it("leaves a tab alone that's headed for an order-page path on another site", async () => {
    const { open } = stubBrowserTabs({
      url: TRANSACTIONS, pendingUrl: "https://example.com/gp/css/summary/edit.html", status: "loading",
    });
    const result = await openRetailerTab(TRANSACTIONS, isAmazonOrderPage);
    expect(result).toEqual({ tabId: open[1]!.id, weOpenedTab: true });
  });

  it.each([
    ["has no visible URL", { url: undefined }],
    ["hasn't loaded anything yet", { url: "", pendingUrl: ORDERS, status: "loading" }],
    ["is on its way from the order pages to the cart", {
      url: ORDERS, pendingUrl: "https://www.target.com/cart", status: "loading",
    }],
  ])("leaves a tab alone that %s", async (_state, tab) => {
    const { open, tabs } = stubBrowserTabs(tab);
    const result = await openRetailerTab(ORDERS);
    expect(result).toEqual({ tabId: open[1]!.id, weOpenedTab: true });
    expect(tabs.update).not.toHaveBeenCalled();
  });

  it.each([
    ["the orders list", ORDERS, ORDERS],
    ["the orders list with a query string", `${ORDERS}?lnk=acct_nav`, ORDERS],
    ["a page below the orders list", `${ORDERS}/123/invoices/456`, ORDERS],
    ["the transactions page", `${TRANSACTIONS}?ref_=abc`, TRANSACTIONS],
  ])("reuses an idle tab on %s, loading the start page fresh", async (_page, url, startUrl) => {
    const { open, tabs } = stubBrowserTabs({ url });
    await expect(openRetailerTab(startUrl)).resolves.toEqual({ tabId: open[0]!.id, weOpenedTab: false });
    expect(tabs.create).not.toHaveBeenCalled();
    expect(tabs.update.mock.calls).toEqual([[open[0]!.id, { url: startUrl }]]);
  });

  it("prefers the order-page tab that's in front (a hidden one can't load the in-store list)", async () => {
    const { open } = stubBrowserTabs({ url: ORDERS }, { url: `${ORDERS}/123`, active: true });
    const result = await openRetailerTab(ORDERS);
    expect(result).toEqual({ tabId: open[1]!.id, weOpenedTab: false });
  });

  it("doesn't share a tab another scrape is using, whether it was reused or opened by that scrape", async () => {
    const { open } = stubBrowserTabs({ url: ORDERS });
    const first = await openRetailerTab(ORDERS);
    const second = await openRetailerTab(ORDERS);
    const third = await openRetailerTab(ORDERS);
    expect(first).toEqual({ tabId: open[0]!.id, weOpenedTab: false });
    expect(second).toEqual({ tabId: open[1]!.id, weOpenedTab: true });
    expect(third).toEqual({ tabId: open[2]!.id, weOpenedTab: true });
  });

  it("gives two scrapes that start together different tabs", async () => {
    stubBrowserTabs({ url: ORDERS });
    const [a, b] = await Promise.all([openRetailerTab(ORDERS), openRetailerTab(ORDERS)]);
    expect(a!.tabId).not.toBe(b!.tabId);
  });

  it("reuses a tab again once the scrape using it is done, and leaves it open", async () => {
    const { open } = stubBrowserTabs({ url: ORDERS }, { url: "https://example.com/" });
    const first = await openRetailerTab(ORDERS);
    await closeRetailerTab(first!.tabId, first!.weOpenedTab);
    expect(open).toHaveLength(2);
    await expect(openRetailerTab(ORDERS)).resolves.toEqual(first);
  });

  it("doesn't pick up a tab that a finished scrape is still closing", async () => {
    const { open } = stubBrowserTabs({ url: "https://example.com/" });
    const first = await openRetailerTab(ORDERS);
    const closing = closeRetailerTab(first!.tabId, true);
    const second = await openRetailerTab(ORDERS);
    await closing;
    expect(open.map((t) => t.id)).toContain(second!.tabId);
  });

  it("releases a reused tab, without closing it, when it fails to load", async () => {
    vi.useFakeTimers();
    const fake = stubBrowserTabs({ url: `${ORDERS}/123` }, { url: "https://example.com/" });
    fake.hangs = true;
    const failed = expect(openRetailerTab(ORDERS)).rejects.toThrow(/did not finish loading/);
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;

    fake.hangs = false;
    await expect(openRetailerTab(ORDERS)).resolves.toEqual({ tabId: fake.open[0]!.id, weOpenedTab: false });
  });

  it("closes a new tab that fails to load", async () => {
    vi.useFakeTimers();
    const fake = stubBrowserTabs({ url: "https://www.target.com/cart" });
    fake.hangs = true;
    const failed = expect(openRetailerTab(ORDERS)).rejects.toThrow(/did not finish loading/);
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    expect(fake.open.map((t) => t.url)).toEqual(["https://www.target.com/cart"]);
  });
});

describe("showRetailerPage", () => {
  const GATED = `${ORDERS}/123/invoices`;

  it("brings a tab already at the page to the front without reloading it", async () => {
    const { open, tabs, focusWindow } = stubBrowserTabs({ url: ORDERS }, { url: GATED, windowId: 2 });
    await showRetailerPage(GATED);
    expect(tabs.update.mock.calls).toEqual([[open[1]!.id, { active: true }]]);
    expect(focusWindow).toHaveBeenCalledWith(2, { focused: true });
    expect(tabs.create).not.toHaveBeenCalled();
  });

  it("opens the page in a new tab in front, leaving tabs on other pages alone", async () => {
    const { tabs } = stubBrowserTabs({ url: "https://www.target.com/cart" }, { url: ORDERS });
    await showRetailerPage(GATED);
    expect(tabs.create).toHaveBeenCalledWith({ url: GATED, active: true });
    expect(tabs.update).not.toHaveBeenCalled();
  });

  it("leaves a tab alone that a scrape is using", async () => {
    const { tabs } = stubBrowserTabs({ url: ORDERS });
    await openRetailerTab(ORDERS);
    tabs.update.mockClear();
    await showRetailerPage(ORDERS);
    expect(tabs.create).toHaveBeenCalledWith({ url: ORDERS, active: true });
    expect(tabs.update).not.toHaveBeenCalled();
  });

  it("leaves its tab free for the next scrape to reuse", async () => {
    const { open } = stubBrowserTabs();
    await showRetailerPage(GATED);
    await expect(openRetailerTab(ORDERS)).resolves.toEqual({ tabId: open[0]!.id, weOpenedTab: false });
  });
});

describe("closeRetailerTab", () => {
  /** Stub a window (id 3) holding the given tab ids. */
  function stubWindow(tabIds: number[]) {
    const remove = vi.fn(async () => {});
    vi.stubGlobal("browser", {
      tabs: {
        get: vi.fn(async (id: number) => {
          if (!tabIds.includes(id)) throw new Error(`No tab with id: ${id}`);
          return { id, windowId: 3 };
        }),
        query: vi.fn(async ({ windowId }: { windowId: number }) =>
          windowId === 3 ? tabIds.map((id) => ({ id })) : [],
        ),
        remove,
      },
    });
    return remove;
  }

  it("closes the tab when its window has other tabs", async () => {
    const remove = stubWindow([7, 8]);
    await closeRetailerTab(7, true);
    expect(remove).toHaveBeenCalledWith(7);
  });

  it("leaves the tab open when it's the last in its window (closing it would close the window)", async () => {
    const remove = stubWindow([7]);
    await closeRetailerTab(7, true);
    expect(remove).not.toHaveBeenCalled();
  });

  it("leaves a tab the scrape reused open", async () => {
    const remove = stubWindow([7, 8]);
    await closeRetailerTab(7, false);
    expect(remove).not.toHaveBeenCalled();
  });

  it("doesn't throw when the tab is already gone", async () => {
    stubWindow([8]);
    await expect(closeRetailerTab(7, true)).resolves.toBeUndefined();
  });
});

describe("waitForContentReady", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves immediately when the content script already pongs", async () => {
    const sendMessage = vi.fn(async () => ({ pong: true }));
    vi.stubGlobal("browser", { tabs: { sendMessage } });
    await expect(waitForContentReady(7)).resolves.toBeUndefined();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(7, { type: "PING" });
  });

  it("polls past the injection gap until the script answers", async () => {
    vi.useFakeTimers();
    const noReceiver = new Error("Could not establish connection. Receiving end does not exist.");
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(noReceiver) // still injecting
      .mockRejectedValueOnce(noReceiver)
      .mockResolvedValueOnce({ pong: true }); // ready
    vi.stubGlobal("browser", { tabs: { sendMessage } });

    const p = waitForContentReady(7);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(p).resolves.toBeUndefined();
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });

  it("throws if the content script never becomes ready within the budget", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("browser", {
      tabs: { sendMessage: vi.fn(async () => { throw new Error("Receiving end does not exist."); }) },
    });
    const p = waitForContentReady(7, 300);
    const assertion = expect(p).rejects.toThrow(/content script not ready within/);
    await vi.advanceTimersByTimeAsync(400);
    await assertion;
  });
});

describe("awaitPageResult", () => {
  // Unique tab ids per test keep the module-level coordinator state isolated.
  it("resolves with the first result matching the predicate", async () => {
    const p = awaitPageResult<{ kind: string }>(101, (r) => r.kind === "want");
    deliverPageResult(101, { kind: "nope" }); // buffered, doesn't match
    deliverPageResult(101, { kind: "want" }); // matches → resolves
    await expect(p).resolves.toEqual({ kind: "want" });
  });

  it("delivers a result that arrived just BEFORE the await (the fast-load race)", async () => {
    deliverPageResult(102, { kind: "early" });
    await expect(awaitPageResult<{ kind: string }>(102, (r) => r.kind === "early")).resolves.toEqual({
      kind: "early",
    });
  });

  it("does not match another tab's result", async () => {
    vi.useFakeTimers();
    const p = awaitPageResult(103, () => true, 1000);
    deliverPageResult(999, { kind: "other-tab" });
    const assertion = expect(p).rejects.toThrow(/no matching page result/);
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    vi.useRealTimers();
  });

  it("rejects on timeout when no matching result arrives", async () => {
    vi.useFakeTimers();
    const p = awaitPageResult<{ kind: string }>(104, (r) => r.kind === "never", 500);
    deliverPageResult(104, { kind: "wrong" });
    const assertion = expect(p).rejects.toThrow(/Tab 104 produced no matching page result within/);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    vi.useRealTimers();
  });

  it("clearTabPageResults rejects pending waiters when a tab closes", async () => {
    const p = awaitPageResult(105, () => true);
    clearTabPageResults(105);
    await expect(p).rejects.toThrow(/Tab 105 was closed/);
  });

  // This is the load-bearing guarantee behind "a navigation is a non-event":
  // a buffered result that no waiter matched must not later satisfy a DIFFERENT
  // predicate (e.g. a stale order-A summary resolving the await for order B).
  it("never lets a buffered non-matching result satisfy a later, differently-predicated waiter", async () => {
    const p1 = awaitPageResult<{ id: string }>(106, (r) => r.id === "A");
    deliverPageResult(106, { id: "A" });
    await expect(p1).resolves.toEqual({ id: "A" });

    // A stale "A" lingers in the buffer (nothing matched it).
    deliverPageResult(106, { id: "A" });

    const p2 = awaitPageResult<{ id: string }>(106, (r) => r.id === "B");
    let settled = false;
    void p2.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false); // did NOT resolve on the stale buffered "A"

    deliverPageResult(106, { id: "B" });
    await expect(p2).resolves.toEqual({ id: "B" });
  });

  it("clearBufferedPageResult drops a stale buffered result so the next await ignores it", async () => {
    vi.useFakeTimers();
    deliverPageResult(107, { id: "stale" });
    clearBufferedPageResult(107); // e.g. at the start of a new scrape on a reused tab
    const p = awaitPageResult(107, () => true, 500);
    const assertion = expect(p).rejects.toThrow(/no matching page result/);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    vi.useRealTimers();
  });
});
