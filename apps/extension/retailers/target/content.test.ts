// @vitest-environment happy-dom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { SELECTORS } from "./selectors";

// The content script is a WXT entrypoint: `defineContentScript` and `browser`
// are WXT globals. Stubbed so the script's own describe() runs against a
// happy-dom page and we can read the PAGE_RESULT it reports.
type Listener = (message: { type: string }, sender: { id: string }) => unknown;

// An <iframe> on the live page; a <div> here because happy-dom tries (and
// noisily fails) to load iframes. Detection is by id either way.
const BOT_CHECK_MODAL = `<div id="px-captcha-modal"></div>`;

let sendMessage: ReturnType<typeof vi.fn>;
let listener: Listener;

/** Load the content script on `url` as a fresh page load. */
async function loadPage(url: string): Promise<void> {
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);
  vi.resetModules();
  const script = (await import("@/entrypoints/target.content")).default as unknown as { main(): void };
  script.main();
}

const posted = () => sendMessage.mock.calls.map(([m]) => (m as { result: unknown }).result);

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  sendMessage = vi.fn(async () => {});
  vi.stubGlobal("defineContentScript", (def: unknown) => def);
  vi.stubGlobal("browser", {
    runtime: {
      id: "lineitem",
      sendMessage,
      onMessage: { addListener: (l: Listener) => { listener = l; } },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("target content script — Target's 'Press & hold' bot check", () => {
  it("reports the check instead of an empty page when it's showing on load", async () => {
    document.body.innerHTML = BOT_CHECK_MODAL;
    await loadPage("https://www.target.com/orders/O1/invoices");
    await vi.advanceTimersByTimeAsync(11_000); // past the 10s readiness wait
    expect(posted()).toEqual([{ pageKind: "bot-check" }]);
  });

  it("reports the check when it appears while the page is still waiting to render", async () => {
    await loadPage("https://www.target.com/orders/O1/invoices");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(posted()).toEqual([]);
    document.body.innerHTML = BOT_CHECK_MODAL; // a blocked API call brought it up
    await vi.advanceTimersByTimeAsync(1_000);
    expect(posted()).toEqual([{ pageKind: "bot-check" }]);
  });

  it("reports the check when a Load more click triggers it, without waiting out the append", async () => {
    document.body.innerHTML = `<div data-test="order-details-link"></div><button>Load more</button>`;
    await loadPage("https://www.target.com/orders");
    await vi.advanceTimersByTimeAsync(500);
    sendMessage.mockClear(); // drop the page-load describe

    listener({ type: "LOAD_MORE" }, { id: "lineitem" });
    document.body.insertAdjacentHTML("beforeend", BOT_CHECK_MODAL);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(posted()).toEqual([{ pageKind: "bot-check" }]);
  });

  it("doesn't click the in-store tab while the check is showing", async () => {
    document.body.innerHTML = `<button data-test="tabInstore" aria-selected="false"></button>${BOT_CHECK_MODAL}`;
    const tab = document.querySelector<HTMLElement>(SELECTORS.tabInstore)!;
    const click = vi.spyOn(tab, "click");
    await loadPage("https://www.target.com/orders");
    await vi.advanceTimersByTimeAsync(500);
    sendMessage.mockClear();

    listener({ type: "DESCRIBE_STORE_ORDERS" }, { id: "lineitem" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(click).not.toHaveBeenCalled();
    expect(posted()).toEqual([{ pageKind: "bot-check" }]);
  });

  it("still reports an ordinary page once its content renders", async () => {
    document.body.innerHTML = `<div class="${SELECTORS.invoiceRow.slice(1)}"></div>`;
    await loadPage("https://www.target.com/orders/O1/invoices");
    await vi.advanceTimersByTimeAsync(500);
    expect(posted()).toEqual([{ pageKind: "invoices", orderId: "O1", invoices: [] }]);
  });
});
