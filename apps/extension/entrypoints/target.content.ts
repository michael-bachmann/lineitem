// apps/extension/entrypoints/target.content.ts
import {
  parseOrdersFromDocument,
  parseInvoicesListFromDocument,
  parseInvoiceDetailFromDocument,
  parseOrderImageMap,
  parseStoreOrdersFromDocument,
  parseStorePurchaseDetailFromDocument,
} from "@/retailers/target/scraper";
import { SELECTORS, isBotCheckShowing } from "@/retailers/target/selectors";
import {
  detectTargetPageKind,
  targetOrderIdFromUrl,
  targetInvoiceIdFromUrl,
  targetReceiptIdFromUrl,
  ordersFingerprint,
  storeOrdersFingerprint,
  type TargetPageResult,
} from "@/retailers/target/page";
import { waitUntil, waitForQuietDom } from "@/lib/dom-wait";
import { dlog } from "@/lib/debug";

/** Actions the adapter triggers on the live page. Neither needs a reply: the
 *  adapter reacts to the PAGE_RESULT the page sends afterwards. */
type ContentMessage =
  | { type: "PING" }
  | { type: "DESCRIBE" }
  | { type: "DESCRIBE_STORE_ORDERS" }
  | { type: "LOAD_MORE" };

/** The "orders" URL (/orders) covers both tabs — switching is client-side, no
 *  navigation — so which list is showing has to be read from the DOM itself
 *  rather than tracked as content-script state. */
function isStoreTabActive(): boolean {
  return document.querySelector(SELECTORS.tabInstore)?.getAttribute("aria-selected") === "true";
}

export default defineContentScript({
  matches: ["*://*.target.com/*"],
  main() {
    browser.runtime.onMessage.addListener((message: ContentMessage, sender) => {
      if (sender.id !== browser.runtime.id) return;
      // PING is the only awaited reply (the readiness handshake). DESCRIBE and
      // LOAD_MORE are fire-and-forget triggers — the page answers with a
      // PAGE_RESULT, so a LOAD_MORE that redirects to step-up never hangs.
      if (message.type === "PING") return Promise.resolve({ pong: true });
      dlog("target-cs", "received", message.type);
      if (message.type === "LOAD_MORE") void loadMore();
      else if (message.type === "DESCRIBE_STORE_ORDERS") void describeStoreOrders();
      else void describe();
    });

    // Announce this page as soon as it's loaded — what makes a navigation (or a
    // step-up redirect) a non-event for the adapter.
    void describe();
  },
});

/** Wait for this page's meaningful DOM. False when Target's "Press & hold" bot
 *  check is showing instead — the content behind it never renders (or is
 *  stale), so the caller reports the check rather than parse an empty page. */
async function ready(selector: string): Promise<boolean> {
  await waitUntil(() => isBotCheckShowing(document) || document.querySelector(selector));
  return !isBotCheckShowing(document);
}

/** Detect the page, wait for its meaningful DOM, parse, and report one result. */
async function describe(): Promise<void> {
  const href = window.location.href;
  switch (detectTargetPageKind(href)) {
    case "login":
      return post({ pageKind: "login" });

    case "orders": {
      if (isStoreTabActive()) {
        // storeOrderCard's wrapper class is shared with the online list (see
        // scraper.test.ts's online fixture), so waiting on it alone can resolve
        // against online cards still mounted mid-tab-switch and report zero
        // in-store receipts. storeOrderCardLink's href pattern is unique to the
        // in-store list, so it can't resolve early like that.
        if (!(await ready(SELECTORS.storeOrderCardLink))) return post({ pageKind: "bot-check" });
        const orders = parseStoreOrdersFromDocument(document);
        return post({
          pageKind: "store-orders",
          orders,
          hasMore: loadMoreButton() !== null,
          fingerprint: storeOrdersFingerprint(orders),
        });
      }
      if (!(await ready(SELECTORS.orderCard))) return post({ pageKind: "bot-check" });
      const orders = parseOrdersFromDocument(document);
      return post({
        pageKind: "orders",
        orders,
        hasMore: loadMoreButton() !== null,
        fingerprint: ordersFingerprint(orders),
      });
    }

    case "invoices": {
      if (!(await ready(SELECTORS.invoiceRow))) return post({ pageKind: "bot-check" });
      return post({
        pageKind: "invoices",
        orderId: targetOrderIdFromUrl(href),
        invoices: parseInvoicesListFromDocument(document),
      });
    }

    case "invoice-detail": {
      if (!(await ready(SELECTORS.invoiceItemRow))) return post({ pageKind: "bot-check" });
      return post({
        pageKind: "invoice-detail",
        orderId: targetOrderIdFromUrl(href),
        invoiceId: targetInvoiceIdFromUrl(href),
        detail: parseInvoiceDetailFromDocument(document),
      });
    }

    case "order-images": {
      if (!(await ready(SELECTORS.orderItemTitle))) return post({ pageKind: "bot-check" });
      return post({
        pageKind: "order-images",
        orderId: targetOrderIdFromUrl(href),
        imageMap: parseOrderImageMap(document),
      });
    }

    case "store-purchase-detail": {
      if (!(await ready(SELECTORS.storeItemWrapper))) return post({ pageKind: "bot-check" });
      return post({
        pageKind: "store-purchase-detail",
        receiptId: targetReceiptIdFromUrl(href),
        detail: parseStorePurchaseDetailFromDocument(document),
        imageMap: parseOrderImageMap(document),
      });
    }

    default:
      // Unrecognized page — nothing awaits it, so don't post (avoids buffer noise).
      return;
  }
}

/** Switch to the in-store tab (if not already there), wait for its list to
 *  render, and describe it. A subsequent LOAD_MORE/DESCRIBE on this same
 *  /orders page reads `isStoreTabActive()` fresh each time, so it keeps
 *  reading the in-store list without any state of its own. */
async function describeStoreOrders(): Promise<void> {
  // Two races hide in this click: the aria-selected flip lands in a later
  // render tick, AND on a freshly loaded page the tab button can be rendered
  // but not yet hydrated, so a single click is silently swallowed. Re-click
  // each poll until the flip is actually observed. On timeout, fall through
  // and describe whatever shows — the adapter fails closed on the wrong kind.
  // Never click while Target's bot check is showing; describe() reports it.
  await waitUntil(() => {
    if (isStoreTabActive() || isBotCheckShowing(document)) return true;
    document.querySelector<HTMLElement>(SELECTORS.tabInstore)?.click();
    return false;
  }, { timeoutMs: 10_000, intervalMs: 500 });
  dlog("target-cs", "in-store tab after click loop:", {
    present: document.querySelector(SELECTORS.tabInstore) !== null,
    active: isStoreTabActive(),
  });
  return describe();
}

/** "Load more" appends rows in-page (no navigation). Click it, wait for the list
 *  to grow, then re-describe so the adapter gets the larger orders list. If a
 *  step-up redirect fires instead, the freshly-loaded login page describes
 *  itself and the adapter's await resolves on that. */
async function loadMore(): Promise<void> {
  const btn = loadMoreButton();
  // No more pages — re-describe shows hasMore:false. Same when Target's bot
  // check is showing: don't click under it, let describe() report it.
  if (!btn || isBotCheckShowing(document)) return describe();
  // storeOrderCardLink, not storeOrderCard, for the same reason as describe()'s
  // wait above — its wrapper class is shared with the online list, so counting
  // it here could count online cards as in-store ones.
  const cardSelector = isStoreTabActive() ? SELECTORS.storeOrderCardLink : SELECTORS.orderCard;
  const before = document.querySelectorAll(cardSelector).length;
  btn.click();
  // Wait for the append to actually land (generously — Firefox's append can lag
  // a few seconds), THEN let the list settle before reading. Reporting a stale
  // list because we gave up too early is what truncated the walk on slow runs.
  // The click can bring up Target's bot check instead of rows — stop waiting
  // then too, so describe() reports it while it's still on screen.
  const grew = await waitUntil(
    () => isBotCheckShowing(document) || document.querySelectorAll(cardSelector).length > before,
    { timeoutMs: 20_000 },
  );
  if (grew) await waitForQuietDom({ quietMs: 400, timeoutMs: 4_000 });
  return describe();
}

function loadMoreButton(): HTMLElement | null {
  return (
    [...document.querySelectorAll<HTMLElement>(SELECTORS.loadMoreButton)].find((b) =>
      /load more/i.test(b.textContent ?? ""),
    ) ?? null
  );
}

function post(result: TargetPageResult): void {
  dlog("target-cs", "posting", result.pageKind);
  browser.runtime.sendMessage({ type: "PAGE_RESULT", result }).catch(() => {});
}
