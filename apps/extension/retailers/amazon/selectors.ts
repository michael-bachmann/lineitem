export const SELECTORS = {
  // Transactions page. A Next.js/React-Native-Web list: every transaction is one
  // `transaction-link` row (no date headers, no order hrefs — the order id is
  // text, "Order #111-..."), and more rows are appended inline as the page
  // scrolls. Class names are hashed (`css-...`), so only `data-testid` is stable.
  transactionRow: '[data-testid="transaction-link"]',
  // Leaf text nodes inside a row: date, descriptor, order id, amount, status.
  transactionText: '[data-testid="text"]',

  // LEGACY transactions layout (paged, server-rendered Amazon UI library). Amazon
  // replaced it in Oct 2026; kept as a fallback in case the rollout is staged.
  // TODO(2026-12-24): if no old-layout reports by now, delete every `legacy*` /
  // `Legacy` bit here, in scraper.ts, page.ts (hasNextPage) and amazon.content.ts.
  legacyDateContainer: ".apx-transaction-date-container",
  legacyLineItem: ".apx-transactions-line-item-component-container",
  legacyAmountSpan: ".a-span3 span, .a-text-right span",
  legacyOrderLink: "a[href*='orderID=']",
  // Amazon's pagination widget emits an input whose `name` encodes the event
  // (`ppw-widgetEvent:DefaultNextPageNavigationEvent:...`). Stable across pages;
  // `aria-labelledby` is present on page 0 only.
  legacyNextPageButton:
    'span.a-button:not(.a-button-disabled) input[type="submit"][name*="NextPageNavigationEvent"]',

  // Order detail page (summary)
  itemBoxPrimary: ".a-fixed-left-grid-inner",
  itemBoxFallback: ".a-fixed-left-grid.item-box, .shipment .a-fixed-left-grid, [class*='od-item'], .yo-item",
  productLink: "a[href*='/dp/'], a[href*='/gp/product/']",
  priceEl: "[data-component='unitPrice'] .a-offscreen, .a-color-price",
  priceFallback: ".a-text-price .a-offscreen, [class*='price']",
  quantityFallback: "[data-component='quantity'], [class*='quantity'], [class*='qty']",

  // Shipment-level container on regular order detail. Each shipment is a
  // `[data-component="shipmentsLeftGrid"]` block containing one
  // `[data-component="shipmentStatus"]` (the status header) and one
  // `[data-component="purchasedItems"]` (the items).
  shipmentRoot: '[data-component="shipmentsLeftGrid"]',
  shipmentStatusText: '[data-component="shipmentStatus"] .od-status-message',

  // Grocery order detection (on summary page)
  groceryProgressTracker: "#f3_food_ProgressTracker",

  // Itemmod page (grocery item list).
  // Each item row is `<div id="<ASIN>-item-grid-row" role="row">`; the line
  // total is `<span id="<ASIN>-item-total-price">`. The id-ends-with form
  // skips the column-header row (which lacks an id) and the divider <hr>
  // elements (which end with `-item-grid-divider`).
  itemmodItemRow: "[id$='-item-grid-row']",
  itemmodLineTotal: "[id$='-item-total-price']",
  // Per-item status box. A row carries one per status Amazon reports on it —
  // "Refunded (3)", "Out of stock (1)", "Replacement for:", "Weight adjusted
  // from est." — so a row can hold several at once, and each must be read on
  // its own rather than by scanning the whole row's text.
  itemmodItemStatus: ".ufpo-item-status",
  // The dollar amount inside a status box, e.g. " -$15.00 ". Absent on boxes
  // that carry no money (a weight adjustment or a substitution note).
  itemmodItemStatusPrice: ".ufpo-item-status-price",

  // Refund summary popover. The trigger element carries the encoded
  // breakdown in its `data-a-popover` JSON attribute. There are multiple
  // popovers on the page; we identify ours by presence of "Refund Total"
  // in the encoded content.
  refundSummaryTrigger: "[data-a-popover]",

  // Amazon's "I am human" bot check: a full page (a checkbox and a "Continue
  // shopping" button, inside the normal nav) served in place of the one asked for.
  botCheck: "#tmms-challenge",
} as const;

export const ASIN_REGEX = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})/;
// Amazon's auth URLs appear as `/ap/signin?...` (query, no trailing slash) as
// well as `/ap/signin/...`. Match the segment when followed by `/`, `?`, or
// end-of-string so a logged-out redirect is detected rather than scraped.
export const AUTH_PAGE_REGEX = /\/ap\/(signin|challenge|cvf)(?:[/?]|$)/i;

/** Whether Amazon served its "I am human" bot check instead of this page. */
export function isBotCheckShowing(doc: Document): boolean {
  return doc.querySelector(SELECTORS.botCheck) !== null;
}

export const TRANSACTIONS_URL =
  "https://www.amazon.com/cpe/yourpayments/transactions";

export function orderDetailUrl(orderId: string): string {
  return `https://www.amazon.com/gp/css/summary/edit.html?orderID=${encodeURIComponent(orderId)}`;
}
