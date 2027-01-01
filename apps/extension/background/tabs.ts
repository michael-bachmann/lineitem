import { dlog } from "@/lib/debug";

/** Default ceiling for a content-script round-trip. A scrape on an already-
 *  loaded page should take well under a second; this only guards against a
 *  content script that received the message but never replies (e.g. a parser
 *  that hung), which `browser.tabs.sendMessage` alone would wait on forever. */
const MESSAGE_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Page-result coordination — the "page owns readiness" model.
//
// A content script describes the page it's on by sending ONE `PAGE_RESULT` once
// the page is loaded and its meaningful DOM has rendered (it owns readiness and
// parsing). The background never polls for readiness or waits on a reply to an
// action that might navigate; it triggers an action (navigate, or an in-page
// command) and then `awaitPageResult` for the next result matching a predicate.
//
// A navigation that destroys the content script is therefore a non-event:
// whichever content script lands on the resulting page sends the next result,
// and the await resolves on that. Auth walls are ordinary results too (the page
// reports a "login" kind), so a mid-walk step-up never hangs or throws.
// ---------------------------------------------------------------------------

interface PageResultWaiter<T> {
  predicate: (result: T) => boolean;
  resolve: (result: T) => void;
  reject: (err: Error) => void;
}

// The newest result for which no waiter was registered yet — covers a result
// that lands a tick before the adapter's await (the cold-start / fast-load
// race). Single-slot: our walks await one result at a time, so a newer result
// supersedes an unconsumed older one.
const bufferedResult = new Map<number, unknown>();
const pageResultWaiters = new Map<number, PageResultWaiter<unknown>[]>();

/**
 * Deliver a page result to the first waiting `awaitPageResult` whose predicate
 * matches, else buffer it for an imminent one. Exported for tests; production
 * wiring is `initPageResultListener`.
 */
export function deliverPageResult(tabId: number, result: unknown): void {
  const queue = pageResultWaiters.get(tabId);
  if (queue) {
    const i = queue.findIndex((w) => w.predicate(result));
    if (i !== -1) {
      const [waiter] = queue.splice(i, 1);
      waiter!.resolve(result);
      return;
    }
  }
  bufferedResult.set(tabId, result);
}

/**
 * Resolve with the next `PAGE_RESULT` from `tabId` whose payload matches
 * `predicate` (or a just-buffered one). Rejects if none arrives within
 * `timeoutMs` — a real "the page never reached the expected state" failure the
 * caller surfaces, rather than a silent hang.
 */
export function awaitPageResult<T>(
  tabId: number,
  predicate: (result: T) => boolean,
  timeoutMs = MESSAGE_TIMEOUT_MS,
): Promise<T> {
  const buffered = bufferedResult.get(tabId);
  if (buffered !== undefined && predicate(buffered as T)) {
    bufferedResult.delete(tabId);
    return Promise.resolve(buffered as T);
  }
  return new Promise<T>((resolve, reject) => {
    const queue = pageResultWaiters.get(tabId) ?? [];
    const waiter: PageResultWaiter<unknown> = {
      predicate: predicate as (r: unknown) => boolean,
      resolve: (r) => {
        clearTimeout(timer);
        resolve(r as T);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    };
    const timer = setTimeout(() => {
      const q = pageResultWaiters.get(tabId);
      const i = q?.indexOf(waiter) ?? -1;
      if (q && i !== -1) q.splice(i, 1);
      reject(new Error(`Tab ${tabId} produced no matching page result within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    queue.push(waiter);
    pageResultWaiters.set(tabId, queue);
  });
}

/** Drop any buffered result and fail any pending waiters for a closed tab. */
export function clearTabPageResults(tabId: number): void {
  bufferedResult.delete(tabId);
  const queue = pageResultWaiters.get(tabId);
  if (queue) {
    pageResultWaiters.delete(tabId);
    for (const w of queue) w.reject(new Error(`Tab ${tabId} was closed`));
  }
}

/**
 * Drop only the buffered (unconsumed) result for a tab, leaving any waiters.
 * An adapter calls this at the start of a scrape so a result left in the buffer
 * by a PREVIOUS run on a reused tab (which is never closed) can't be matched as
 * if it were the current page.
 */
export function clearBufferedPageResult(tabId: number): void {
  bufferedResult.delete(tabId);
}

let pageResultListenerReady = false;

/** Wire `PAGE_RESULT` messages and tab-close cleanup to the coordinator above.
 *  Called once at service-worker startup so the listener is live before any
 *  scrape — a result from the very first page load can't be missed. Idempotent. */
export function initPageResultListener(): void {
  if (pageResultListenerReady) return;
  pageResultListenerReady = true;
  browser.runtime.onMessage.addListener((message: unknown, sender) => {
    if (
      typeof message === "object" &&
      message !== null &&
      (message as { type?: string }).type === "PAGE_RESULT" &&
      sender.tab?.id !== undefined
    ) {
      // `result` is unvalidated here — the adapter recovers its retailer-specific
      // type via awaitPageResult<T>. Safe because the sender is our own extension
      // (content scripts), gated by the extension-id check on the content side.
      deliverPageResult(sender.tab.id, (message as { result: unknown }).result);
    }
  });
  browser.tabs.onRemoved.addListener((tabId) => clearTabPageResults(tabId));
}

/** Readiness handshake budget. A tab reports `status: "complete"` before its
 *  content script has finished injecting (most visibly on Firefox), so callers
 *  that just navigated poll PING until the script answers PONG before sending a
 *  real message — see waitForContentReady. */
const READY_PING_INTERVAL_MS = 100;
const READY_TIMEOUT_MS = 15_000;

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Tab navigation + readiness handshake.
//
// Both retailer adapters now drive pages through the page-result model above.
// These remain because openRetailerTab still has to bring a tab to its start URL
// and confirm the content script is live (PING/PONG) before the first describe;
// the adapters' own navigations go through browser.tabs.update + awaitPageResult.
// ---------------------------------------------------------------------------

/**
 * Resolve once the tab's content script answers a PING — i.e. it's injected and
 * listening. The load event (`status: "complete"`) fires before content scripts
 * inject, so navigating then immediately messaging the page races the
 * injection. Polling an idempotent PING (no side effects, unlike retrying a real
 * scrape message) closes that gap deterministically for every navigation, which
 * is why the navigation primitives below await it before returning.
 */
export async function waitForContentReady(
  tabId: number,
  timeoutMs = READY_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let waited = false;
  for (;;) {
    try {
      const res = await browser.tabs.sendMessage(tabId, { type: "PING" });
      if ((res as { pong?: boolean } | undefined)?.pong) {
        // Surface only when readiness actually lagged the load event — proof the
        // handshake did real work, without a line per poll.
        if (waited) console.info(`[tabs] tab ${tabId} content script ready after wait`);
        return;
      }
    } catch {
      // No receiver yet — content script still injecting. Fall through and retry.
    }
    if (Date.now() >= deadline) {
      throw new Error(`Tab ${tabId} content script not ready within ${timeoutMs / 1000}s`);
    }
    waited = true;
    await delay(READY_PING_INTERVAL_MS);
  }
}

/** Tabs a running scrape is driving; nothing else may navigate them. In memory
 *  only: a scrape can't outlive the service worker that holds this. */
const tabsInUse = new Set<number>();

/** Whether `url` is `startUrl` or a page below it. Compares paths, so
 *  `/orders-help`, or a login page with `/orders` in its query, doesn't count. */
function isAtOrBelow(url: string, startUrl: string): boolean {
  const { pathname } = new URL(url);
  const startPath = new URL(startUrl).pathname;
  return pathname === startPath || pathname.startsWith(`${startPath}/`);
}

/**
 * Get a tab for a scrape, loaded at `startUrl`, and mark it in use until
 * `closeRetailerTab`. Reuses an open tab only if it's already on the retailer's
 * order pages and no other scrape is using it. Any other tab is the user's (a
 * cart, a checkout) and is left alone: the scrape opens its own in the background.
 *
 * `isOrderPage` says which pages on `startUrl`'s site are order pages. Every page
 * the walk ends on should count, or the tab can't be reused by the next scrape.
 */
export async function openRetailerTab(
  startUrl: string,
  isOrderPage = (url: string) => isAtOrBelow(url, startUrl),
): Promise<{ tabId: number; weOpenedTab: boolean } | null> {
  const { hostname: domain, origin } = new URL(startUrl);
  const existingTabs = await browser.tabs.query({ url: `*://*.${domain}/*` });
  dlog("tabs", `${existingTabs.length} candidate tab(s) for ${domain}`,
    existingTabs.map((t) => ({ id: t.id, url: t.url })));
  // `url` is the last page that committed; `pendingUrl` (Chrome only) is where a
  // tab still loading is headed.
  const reusableAt = (url?: string) => !!url && new URL(url).origin === origin && isOrderPage(url);
  const idle = existingTabs.filter((t) =>
    t.id !== undefined && !tabsInUse.has(t.id) && reusableAt(t.url) && reusableAt(t.pendingUrl ?? t.url));
  // Prefer one in front: Target's in-store list never loads in a hidden tab.
  const reused = idle.find((t) => t.active) ?? idle[0];

  // Reusing a tab must not await between the query above and the claim below, or
  // two scrapes starting together could both pick it.
  const tabId = reused ? reused.id : (await browser.tabs.create({ url: startUrl, active: false })).id;
  if (!tabId) return null;
  tabsInUse.add(tabId);

  try {
    if (!reused) {
      await waitForTabLoad(tabId);
    } else if (reused.url !== startUrl || reused.status !== "complete") {
      await navigateTab(tabId, startUrl); // includes the readiness handshake
    } else {
      // Already at the target URL and loaded — confirm the content script is live
      // (it normally is, but a reused tab could still be mid-(re)injection).
      await waitForContentReady(tabId);
    }
  } catch (err) {
    await closeRetailerTab(tabId, !reused);
    throw err;
  }

  return { tabId, weOpenedTab: !reused };
}

/**
 * End a scrape's use of its tab, closing it if the scrape opened it — unless
 * it's the last one in its window. The user may have closed the others
 * mid-scrape, and removing the last tab closes the whole window (side panel
 * included), which looks like a crash. The next scrape reuses a tab left behind,
 * unless it ended off the order pages (at a sign-in page). That one stays, but
 * they don't pile up: with it in the window, the next scrape's tab isn't the last
 * and gets closed.
 */
export async function closeRetailerTab(tabId: number, weOpenedTab: boolean): Promise<void> {
  if (weOpenedTab) {
    try {
      const { windowId } = await browser.tabs.get(tabId);
      const tabsInWindow = await browser.tabs.query({ windowId });
      if (tabsInWindow.length > 1) await browser.tabs.remove(tabId);
    } catch {
      // Already closed — nothing to clean up.
    }
  }
  // Last, so another scrape can't pick up a tab that's about to close.
  tabsInUse.delete(tabId);
}

/**
 * Put `url` in front of the user, to sign in or clear a bot check. Shows a tab
 * already at exactly that page as it is (a reload could take the check off
 * screen), else opens a new one; never navigates a tab. Not a scrape, so the tab
 * isn't marked in use and the next scrape can reuse it.
 */
export async function showRetailerPage(url: string): Promise<void> {
  const existingTabs = await browser.tabs.query({ url: `*://*.${new URL(url).hostname}/*` });
  const tab = existingTabs.find((t) =>
    t.id !== undefined && !tabsInUse.has(t.id) && (t.pendingUrl ?? t.url) === url);
  if (tab) {
    await browser.tabs.update(tab.id!, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
  } else {
    await browser.tabs.create({ url, active: true });
  }
}

/**
 * Navigate an existing tab to `url` and resolve once the NEW page finishes
 * loading. The load listener is attached BEFORE the navigation is issued, and
 * there is deliberately no "already complete?" short-circuit — right after
 * `tabs.update` a tab can still report the previous page's `status: "complete"`
 * (consistently on Firefox), which would otherwise resolve immediately and let
 * us scrape the old page. We only resolve on a `complete` event that arrives
 * after we start navigating.
 */
export function navigateTab(tabId: number, url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(updateListener);
      browser.tabs.onRemoved.removeListener(removeListener);
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Tab ${tabId} did not finish loading ${url} within 30 seconds`));
    }, 30_000);

    const updateListener = (updatedTabId: number, changeInfo: { status?: string }) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        cleanup();
        // "complete" fires before the content script injects — resolve only once
        // the readiness handshake confirms it's listening, so the caller's next
        // message can't race the injection.
        waitForContentReady(tabId).then(resolve, reject);
      }
    };

    const removeListener = (removedTabId: number) => {
      if (removedTabId === tabId) {
        cleanup();
        reject(new Error(`Tab ${tabId} was closed while waiting for it to load`));
      }
    };

    // Attach BEFORE navigating: the new page's "complete" can't be missed, and
    // the old page's lingering "complete" is never observed.
    browser.tabs.onUpdated.addListener(updateListener);
    browser.tabs.onRemoved.addListener(removeListener);
    browser.tabs.update(tabId, { url }).catch((err) => {
      cleanup();
      reject(err);
    });
  });
}

/**
 * Wait for a tab to reach "complete" status. Attaches listeners before
 * checking current status to avoid a race where the tab finishes loading
 * between the navigation call and listener registration.
 */
export function waitForTabLoad(tabId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(updateListener);
      browser.tabs.onRemoved.removeListener(removeListener);
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Tab ${tabId} did not finish loading within 30 seconds`));
    }, 30_000);

    const updateListener = (
      updatedTabId: number,
      changeInfo: { status?: string },
    ) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        cleanup();
        waitForContentReady(tabId).then(resolve, reject);
      }
    };

    const removeListener = (removedTabId: number) => {
      if (removedTabId === tabId) {
        cleanup();
        reject(new Error(`Tab ${tabId} was closed while waiting for it to load`));
      }
    };

    // Attach listeners first to avoid missing the "complete" event
    browser.tabs.onUpdated.addListener(updateListener);
    browser.tabs.onRemoved.addListener(removeListener);

    // Check if the tab already finished loading before listeners were attached
    browser.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete") {
        cleanup();
        waitForContentReady(tabId).then(resolve, reject);
      }
    }).catch(() => {
      cleanup();
      reject(new Error(`Tab ${tabId} no longer exists`));
    });
  });
}
