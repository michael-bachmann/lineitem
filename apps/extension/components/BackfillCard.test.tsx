// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackfillProgress, BackfillResult, MessageBroadcast, MessageRequest } from "@/lib/types";

// The message bus is faked at the browser boundary: `replies` holds the
// background's answer per request type, and `broadcast` pushes to the card.
const { listeners, sent, replies } = vi.hoisted(() => ({
  listeners: new Set<(message: unknown) => void>(),
  sent: [] as { type: string }[],
  replies: {} as Record<string, Promise<unknown>>,
}));
vi.mock("wxt/browser", () => ({
  browser: {
    runtime: {
      sendMessage: async (message: MessageRequest) => {
        sent.push(message);
        return replies[message.type];
      },
      onMessage: {
        addListener: (l: (message: unknown) => void) => listeners.add(l),
        removeListener: (l: (message: unknown) => void) => listeners.delete(l),
      },
    },
  },
}));

import BackfillCard from "./BackfillCard";
import BackfillPrompt from "./BackfillPrompt";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const scraping = (index: number): BackfillProgress => ({ status: "scraping", retailer: "amazon", index, total: 20 });
const result: BackfillResult = {
  transactionsBackfilled: 15, itemsLearned: 31, hasUnbackfilled: false, failed: 0, byRetailer: [],
};

let root: Root;
let container: HTMLElement;

const render = (ui: ReactElement) => act(async () => root.render(ui));
const broadcast = (message: MessageBroadcast) => act(async () => listeners.forEach((l) => l(message)));
const text = () => container.textContent!;
const button = (name: RegExp) => [...container.querySelectorAll("button")].find((b) => name.test(b.textContent!));
const click = (name: RegExp) => act(async () => button(name)!.click());

/** A reply the test delivers when it chooses to. */
function deferReply(type: MessageRequest["type"]) {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  replies[type] = promise;
  return (reply: unknown) => act(async () => resolve(reply));
}

beforeEach(() => {
  listeners.clear();
  sent.length = 0;
  for (const type of Object.keys(replies)) delete replies[type];
  replies.GET_BACKFILL_STATUS = Promise.resolve({ progress: null });
  replies.CANCEL_BACKFILL = Promise.resolve({ ok: true, running: true });
  replies.START_BACKFILL = new Promise(() => {}); // held open while the run is active
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(async () => root.unmount()));

describe("BackfillCard — mounting", () => {
  it("offers to start when no backfill is running", async () => {
    await render(<BackfillCard />);
    expect(button(/Backfill last 12 months/)).toBeDefined();
  });

  it("picks up a running backfill's progress, with a Cancel that works", async () => {
    replies.GET_BACKFILL_STATUS = Promise.resolve({ progress: scraping(3) });
    await render(<BackfillCard />);
    expect(text()).toContain("Scraping Amazon order 3 of 20");

    await broadcast({ type: "BACKFILL_PROGRESS", event: scraping(4) });
    expect(text()).toContain("Scraping Amazon order 4 of 20");

    await click(/Cancel/);
    expect(sent.map((m) => m.type)).toContain("CANCEL_BACKFILL");
  });

  it("doesn't flash the start button before it knows whether one is running", async () => {
    const answerStatus = deferReply("GET_BACKFILL_STATUS");
    await render(<BackfillCard />);
    expect(button(/Backfill last 12 months/)).toBeUndefined();
    await answerStatus({ progress: scraping(3) });
    expect(button(/Cancel/)).toBeDefined();
  });

  it("still offers to start when the status can't be read", async () => {
    replies.GET_BACKFILL_STATUS = Promise.reject(new Error("no receiver"));
    await render(<BackfillCard />);
    expect(button(/Backfill last 12 months/)).toBeDefined();
  });

  it("ignores a status reply that arrives after newer progress", async () => {
    const answerStatus = deferReply("GET_BACKFILL_STATUS");
    await render(<BackfillCard />);
    await broadcast({ type: "BACKFILL_PROGRESS", event: scraping(5) });
    await answerStatus({ progress: scraping(4) });
    expect(text()).toContain("order 5 of 20");
  });

  it("ignores a status reply that arrives after the run ended", async () => {
    const answerStatus = deferReply("GET_BACKFILL_STATUS");
    await render(<BackfillCard />);
    await broadcast({ type: "BACKFILL_ENDED", outcome: { ok: true, result } });
    await answerStatus({ progress: scraping(20) });
    expect(text()).toContain("31 items");
    expect(button(/Cancel/)).toBeUndefined();
  });
});

describe("BackfillCard — how a run it didn't start ends", () => {
  beforeEach(async () => {
    replies.GET_BACKFILL_STATUS = Promise.resolve({ progress: scraping(3) });
    await render(<BackfillCard />);
  });

  it("shows the result when it finishes", async () => {
    await broadcast({ type: "BACKFILL_ENDED", outcome: { ok: true, result } });
    expect(text()).toContain("Learned 31 items from 15 transactions");
  });

  it("resets when it's cancelled", async () => {
    await broadcast({ type: "BACKFILL_ENDED", outcome: { canceled: true } });
    expect(button(/Backfill last 12 months/)).toBeDefined();
  });

  it("shows the error when it fails", async () => {
    await broadcast({ type: "BACKFILL_ENDED", outcome: { error: "YNAB API 500" } });
    expect(text()).toContain("Backfill failed: YNAB API 500");
  });

  it("resets on Cancel when the background no longer has a run to cancel", async () => {
    // The service worker was stopped mid-run, so no end will ever be broadcast.
    replies.CANCEL_BACKFILL = Promise.resolve({ ok: true, running: false });
    await click(/Cancel/);
    expect(button(/Backfill last 12 months/)).toBeDefined();
  });
});

describe("BackfillCard — a run it started", () => {
  it("shows progress, then the result", async () => {
    const answerStart = deferReply("START_BACKFILL");
    await render(<BackfillCard />);
    await click(/Backfill last 12 months/);
    expect(text()).toContain("Preparing");

    await broadcast({ type: "BACKFILL_PROGRESS", event: scraping(1) });
    expect(text()).toContain("order 1 of 20");

    await broadcast({ type: "BACKFILL_ENDED", outcome: { ok: true, result } });
    await answerStart({ ok: true, result });
    expect(text()).toContain("Learned 31 items");
  });

  it("shows why a run couldn't start", async () => {
    replies.START_BACKFILL = Promise.resolve({ error: "Backfill already running" });
    await render(<BackfillCard />);
    await click(/Backfill last 12 months/);
    expect(text()).toContain("Backfill already running");
  });
});

describe("BackfillPrompt", () => {
  it("disables Continue while a backfill is running, including one it reattached to", async () => {
    replies.GET_BACKFILL_STATUS = Promise.resolve({ progress: scraping(3) });
    await render(<BackfillPrompt onContinue={() => {}} />);
    expect(button(/Backfill running/)!.disabled).toBe(true);

    await broadcast({ type: "BACKFILL_ENDED", outcome: { ok: true, result } });
    expect(button(/Continue/)!.disabled).toBe(false);
  });
});
