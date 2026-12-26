// @vitest-environment happy-dom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

// The content script is a WXT entrypoint: `defineContentScript` and `browser`
// are WXT globals. Stubbed so the script's own describe() runs against a
// happy-dom page and we can read the PAGE_RESULT it reports.

// Trimmed from a captured check page (Dec 2026).
const BOT_CHECK = `
  <div id="tmms-challenge">
    <h4>Check the box to continue.</h4>
    <form method="POST" action="/checkpoint/validate" id="checkpointForm">
      <input type="checkbox" id="continueCheck" name="continueCheck" value="true">
      <button type="submit">Continue shopping</button>
    </form>
  </div>`;

let sendMessage: ReturnType<typeof vi.fn>;

/** Load the content script on `url` as a fresh page load. */
async function loadPage(url: string): Promise<void> {
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);
  vi.resetModules();
  const script = (await import("@/entrypoints/amazon.content")).default as unknown as { main(): void };
  script.main();
}

const posted = () => sendMessage.mock.calls.map(([m]) => (m as { result: unknown }).result);

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  sendMessage = vi.fn(async () => {});
  vi.stubGlobal("defineContentScript", (def: unknown) => def);
  vi.stubGlobal("browser", {
    runtime: { id: "lineitem", sendMessage, onMessage: { addListener: () => {} } },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("amazon content script — Amazon's 'I am human' bot check", () => {
  it.each([
    ["the transactions list", "https://www.amazon.com/cpe/yourpayments/transactions"],
    ["an order page", "https://www.amazon.com/gp/css/summary/edit.html?orderID=111-A"],
    ["a URL we don't otherwise recognize", "https://www.amazon.com/checkpoint"],
  ])("reports the check right away when it's served at %s", async (_where, url) => {
    document.body.innerHTML = BOT_CHECK;
    await loadPage(url);
    expect(posted()).toEqual([{ pageKind: "bot-check" }]);
    await vi.advanceTimersByTimeAsync(15_000); // past every readiness wait
    expect(posted()).toHaveLength(1);
  });

  it("leaves the check for the user: never ticks the box or submits the form", async () => {
    document.body.innerHTML = BOT_CHECK;
    const submit = vi.fn((e: Event) => e.preventDefault());
    document.querySelector("form")!.addEventListener("submit", submit);
    await loadPage("https://www.amazon.com/cpe/yourpayments/transactions");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(document.querySelector<HTMLInputElement>("#continueCheck")!.checked).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });

  it("still reports an ordinary page once its content renders", async () => {
    document.body.innerHTML = `<div data-testid="transaction-link"></div>`;
    await loadPage("https://www.amazon.com/cpe/yourpayments/transactions");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(posted()).toMatchObject([{ pageKind: "transactions" }]);
  });
});
