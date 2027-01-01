import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackfillProgress, BackfillResult, MessageBroadcast, MessageRequest } from "@/lib/types";

// The message router is a WXT entrypoint: `defineBackground`, `browser` and
// `chrome` are globals there. Stubbed so its real listener can be driven with
// messages, around a runBackfill each test settles by hand.
const { sendMessage, runBackfill, saveSettings } = vi.hoisted(() => ({
  sendMessage: vi.fn(async (_message: unknown) => {}),
  runBackfill: vi.fn(),
  saveSettings: vi.fn(async () => {}),
}));
vi.mock("wxt/browser", () => ({
  browser: { storage: { local: { get: async () => ({ learnedDataAdopted: true }) } } },
}));
vi.mock("@/background/backfill", () => ({ runBackfill }));
vi.mock("@/background/embedder", () => ({ ensureModelLoaded: async () => {} }));
vi.mock("@/background/sync", () => ({ performSync: vi.fn(), resetActiveSync: vi.fn() }));
vi.mock("@/background/approval", () => ({ approveTransaction: vi.fn(), approveBatch: vi.fn() }));
vi.mock("@/background/tabs", () => ({ openRetailerTab: vi.fn(), initPageResultListener: vi.fn() }));
vi.mock("@/lib/oauth", () => ({ runOAuthFlow: vi.fn() }));
vi.mock("@/lib/ynab", () => ({ getCategories: async () => [], NeedsReauthError: class extends Error {} }));
vi.mock("@/lib/db", () => ({ putCategories: async () => {} }));
vi.mock("@/lib/settings", () => ({
  getSettings: async () => ({ accessToken: "tok", planId: "plan-a" }),
  saveSettings,
}));

type Listener = (message: MessageRequest | MessageBroadcast, sender: unknown, reply: (r: unknown) => void) => boolean;
let listener: Listener;

/** Send the background a message, as the side panel would. */
const send = (message: MessageRequest) =>
  new Promise<unknown>((resolve) => void listener(message, {}, resolve));

const broadcasts = () => sendMessage.mock.calls.map(([m]) => m as MessageBroadcast);

const result: BackfillResult = {
  transactionsBackfilled: 1, itemsLearned: 2, hasUnbackfilled: false, failed: 0, byRetailer: [],
};

interface Run {
  signal: AbortSignal;
  onProgress: (e: BackfillProgress) => void;
  finish: (r: BackfillResult) => void;
  fail: (e: unknown) => void;
}

/** Start a backfill and wait until it is under way. `reply` is START_BACKFILL's. */
async function startRun(): Promise<Run & { reply: Promise<unknown> }> {
  let run!: Run;
  runBackfill.mockImplementationOnce(
    ({ signal, onProgress }: Pick<Run, "signal" | "onProgress">) =>
      new Promise<BackfillResult>((finish, fail) => {
        run = { signal, onProgress, finish, fail };
        signal.addEventListener("abort", () => fail(signal.reason));
      }),
  );
  const reply = send({ type: "START_BACKFILL", fromDate: "2026-01-01" });
  await vi.waitFor(() => expect(run).toBeDefined());
  return { ...run, reply };
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  vi.stubGlobal("chrome", {});
  vi.stubGlobal("browser", {
    runtime: {
      sendMessage,
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: (l: Listener) => { listener = l; } },
    },
  });
  ((await import("@/entrypoints/background")).default as unknown as () => void)();
});

describe("GET_BACKFILL_STATUS", () => {
  it("reports no progress while idle", async () => {
    expect(await send({ type: "GET_BACKFILL_STATUS" })).toEqual({ progress: null });
  });

  it("reports the latest progress while a run is active, and none once it has ended", async () => {
    const run = await startRun();
    expect(await send({ type: "GET_BACKFILL_STATUS" })).toEqual({ progress: { status: "preparing" } });

    run.onProgress({ status: "listing", retailer: "amazon", count: 2 });
    run.onProgress({ status: "scraping", retailer: "amazon", index: 3, total: 20 });
    expect(await send({ type: "GET_BACKFILL_STATUS" })).toEqual({
      progress: { status: "scraping", retailer: "amazon", index: 3, total: 20 },
    });

    run.finish(result);
    await run.reply;
    expect(await send({ type: "GET_BACKFILL_STATUS" })).toEqual({ progress: null });
  });

  it("starts the next run from 'preparing', not the last run's progress", async () => {
    const first = await startRun();
    first.onProgress({ status: "scraping", retailer: "amazon", index: 20, total: 20 });
    first.finish(result);
    await first.reply;

    await startRun();
    expect(await send({ type: "GET_BACKFILL_STATUS" })).toEqual({ progress: { status: "preparing" } });
  });
});

describe("how a run ended", () => {
  it("is broadcast after the last progress event, matching START_BACKFILL's reply", async () => {
    const run = await startRun();
    run.onProgress({ status: "scraping", retailer: "amazon", index: 1, total: 1 });
    run.finish(result);

    expect(await run.reply).toEqual({ ok: true, result });
    expect(broadcasts()).toEqual([
      { type: "BACKFILL_PROGRESS", event: { status: "scraping", retailer: "amazon", index: 1, total: 1 } },
      { type: "BACKFILL_ENDED", outcome: { ok: true, result } },
    ]);
  });

  it("is broadcast as an error when the run fails", async () => {
    const run = await startRun();
    run.fail(new Error("YNAB API 500"));
    await run.reply;
    expect(broadcasts()).toEqual([{ type: "BACKFILL_ENDED", outcome: { error: "YNAB API 500" } }]);
  });

  it("is broadcast as cancelled, whichever panel cancelled it", async () => {
    const run = await startRun();
    expect(await send({ type: "CANCEL_BACKFILL" })).toEqual({ ok: true, running: true });
    await run.reply;
    expect(broadcasts()).toEqual([{ type: "BACKFILL_ENDED", outcome: { canceled: true } }]);
  });

  it("is broadcast as cancelled by a plan switch, which commits only after the run has stopped", async () => {
    let settle!: () => void;
    runBackfill.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => { settle = () => reject(signal.reason); }),
    );
    const reply = send({ type: "START_BACKFILL", fromDate: "2026-01-01" });
    await vi.waitFor(() => expect(settle).toBeDefined());

    const switched = send({ type: "SAVE_PLAN", planId: "plan-b", planName: "B" });
    await new Promise((resolve) => setTimeout(resolve)); // the switch is now waiting on the run
    expect(saveSettings).not.toHaveBeenCalled();

    settle();
    expect(await switched).toEqual({ ok: true });
    expect(await reply).toEqual({ canceled: true });
    expect(saveSettings).toHaveBeenCalledWith({ planId: "plan-b", planName: "B" });
    expect(broadcasts()).toEqual([{ type: "BACKFILL_ENDED", outcome: { canceled: true } }]);
  });

  it("isn't broadcast when a second start is refused — the first run is still going", async () => {
    await startRun();
    expect(await send({ type: "START_BACKFILL", fromDate: "2026-01-01" })).toEqual({
      error: "Backfill already running",
    });
    expect(broadcasts()).toEqual([]);
    expect(await send({ type: "GET_BACKFILL_STATUS" })).toEqual({ progress: { status: "preparing" } });
  });
});

describe("CANCEL_BACKFILL", () => {
  it("says when there was nothing to cancel", async () => {
    expect(await send({ type: "CANCEL_BACKFILL" })).toEqual({ ok: true, running: false });
  });
});

it("doesn't answer its own broadcasts", () => {
  const reply = vi.fn();
  expect(listener({ type: "BACKFILL_ENDED", outcome: { canceled: true } }, {}, reply)).toBe(false);
  expect(reply).not.toHaveBeenCalled();
});
