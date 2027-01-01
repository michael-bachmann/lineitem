/**
 * Like `Promise.all(items.map(fn))`, but awaits each call before starting the
 * next — i.e. a sequential async map. Use it where the calls must not overlap:
 * one retailer browser tab at a time, one embedder pass at a time. (remeda is
 * synchronous, and `Promise.all(map(...))` would run everything concurrently.)
 */
export async function mapSeries<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (const item of items) results.push(await fn(item));
  return results;
}

/**
 * Resolve after `baseMs` plus a random extra of up to `jitterMs`. For pacing a
 * series of requests to someone else's site: the base keeps them from landing
 * back-to-back, the jitter keeps them from landing on a fixed beat.
 */
export function jitteredDelay(baseMs: number, jitterMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, baseMs + Math.random() * jitterMs));
}
