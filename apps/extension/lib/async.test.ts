import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jitteredDelay, mapSeries } from "./async";

describe("jitteredDelay", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Milliseconds until the delay resolves, given what Math.random returns. */
  async function waited(random: number): Promise<number> {
    vi.spyOn(Math, "random").mockReturnValue(random);
    const start = Date.now();
    const done = jitteredDelay(1_000, 1_500).then(() => Date.now() - start);
    await vi.runAllTimersAsync();
    return done;
  }

  it("waits the base time plus a random share of the jitter", async () => {
    expect(await waited(0.5)).toBe(1_750);
  });

  it("never waits less than the base time", async () => {
    expect(await waited(0)).toBe(1_000);
  });

  it("stays under base + jitter", async () => {
    expect(await waited(0.999)).toBeLessThan(2_500);
  });
});

describe("mapSeries", () => {
  it("maps in order", async () => {
    const result = await mapSeries(["a", "b", "c"], async (item) => item.toUpperCase());
    expect(result).toEqual(["A", "B", "C"]);
  });

  it("awaits each call before starting the next (no overlap)", async () => {
    const events: string[] = [];
    const defer = (ms: number) => new Promise((r) => setTimeout(r, ms));

    await mapSeries([30, 10, 0], async (ms) => {
      events.push(`start ${ms}`);
      await defer(ms);
      events.push(`end ${ms}`);
    });

    // If they ran concurrently the shorter delays would finish first and
    // interleave; sequential execution keeps every start/end strictly paired.
    expect(events).toEqual([
      "start 30", "end 30",
      "start 10", "end 10",
      "start 0", "end 0",
    ]);
  });

  it("returns an empty array for empty input", async () => {
    expect(await mapSeries([], async (x) => x)).toEqual([]);
  });

  it("rejects and stops the series when a call rejects", async () => {
    const seen: number[] = [];
    await expect(
      mapSeries([1, 2, 3], async (n) => {
        seen.push(n);
        if (n === 2) throw new Error("boom");
        return n;
      }),
    ).rejects.toThrow("boom");
    // The throw propagates and later items never run (sequential short-circuit).
    expect(seen).toEqual([1, 2]);
  });
});
