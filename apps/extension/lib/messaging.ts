import { browser } from "wxt/browser";
import type {
  ApprovalItem,
  BackfillOutcome,
  BackfillProgress,
  BlockedRetailer,
  Category,
  MessageBroadcast,
  MessageRequest,
  QueueEntry,
} from "./types";
import type { Settings } from "./settings";
import type { YnabPlan } from "./ynab";

/**
 * Typed client over the background message bus. Components call these named
 * helpers instead of scattering `browser.runtime.sendMessage({ type })` string
 * literals; presentational views never import this — they take view-state as
 * props. Covers every `MessageRequest` the side panel sends.
 *
 * Responses are typed for the consumer (optional `error` + the success
 * payload); the background `handleMessage` returns the underlying union.
 */

/** The plan shape crossing the message bus — aliased to the API client's type
 *  so the two ends of the boundary can't silently drift. */
export type PlanInfo = YnabPlan;

/** Request-typed send (the response shape is per-message, asserted by callers). */
function send(message: MessageRequest): Promise<unknown> {
  return browser.runtime.sendMessage(message);
}

export async function startOAuth(): Promise<{ error?: string }> {
  return (await send({ type: "START_OAUTH" })) as { error?: string };
}

export async function getDefaultPlan(): Promise<{ error?: string; plan?: PlanInfo }> {
  return (await send({ type: "GET_DEFAULT_PLAN" })) as { error?: string; plan?: PlanInfo };
}

/** List every budget the token can access — for the Settings budget switcher. */
export async function getPlans(): Promise<{ error?: string; plans?: PlanInfo[] }> {
  return (await send({ type: "GET_PLANS" })) as { error?: string; plans?: PlanInfo[] };
}

export async function savePlan(planId: string, planName: string): Promise<{ error?: string }> {
  return (await send({ type: "SAVE_PLAN", planId, planName })) as { error?: string };
}

export async function startBackfill(
  fromDate: string,
  retailers?: string[],
): Promise<BackfillOutcome> {
  return (await send({ type: "START_BACKFILL", fromDate, retailers })) as BackfillOutcome;
}

/** `running` is whether there was a backfill to cancel. */
export async function cancelBackfill(): Promise<{ running: boolean }> {
  return (await send({ type: "CANCEL_BACKFILL" })) as { running: boolean };
}

/** The running backfill's latest progress, or null when none is running. */
export async function getBackfillStatus(): Promise<{ progress: BackfillProgress | null }> {
  return (await send({ type: "GET_BACKFILL_STATUS" })) as { progress: BackfillProgress | null };
}

export async function refreshCategories(): Promise<{ error?: string }> {
  return (await send({ type: "REFRESH_CATEGORIES" })) as { error?: string };
}

export async function clearSettings(): Promise<void> {
  await send({ type: "CLEAR_SETTINGS" });
}

export async function getSettings(): Promise<Partial<Settings> & { error?: string }> {
  return (await send({ type: "GET_SETTINGS" })) as Partial<Settings> & { error?: string };
}

export async function getCategories(): Promise<{ categories?: Category[]; error?: string }> {
  return (await send({ type: "GET_CATEGORIES" })) as { categories?: Category[]; error?: string };
}

export async function sync(): Promise<{ queue?: QueueEntry[]; blocked?: BlockedRetailer[]; error?: string }> {
  return (await send({ type: "SYNC" })) as {
    queue?: QueueEntry[];
    blocked?: BlockedRetailer[];
    error?: string;
  };
}

/** Open/focus the retailer's tab so the user can sign in, then they tap Sync.
 *  `url` overrides the destination — for a step-up block, the gated page that
 *  forces the challenge (the orders list alone looks already signed in). */
export async function openRetailer(retailer: string, url?: string): Promise<{ error?: string }> {
  return (await send({ type: "OPEN_RETAILER", retailer, url })) as { error?: string };
}

export async function approveTransaction(
  ynabTransactionId: string,
  items: ApprovalItem[],
): Promise<{ error?: string }> {
  return (await send({ type: "APPROVE_TRANSACTION", ynabTransactionId, items })) as {
    error?: string;
  };
}

export interface ApproveBatchResponse {
  error?: string;
  /** Ids actually written to YNAB — the caller removes only these from the queue. */
  approvedIds?: string[];
  /** Per-transaction failure descriptions ("txId: reason"). */
  errors?: string[];
}

export async function approveBatch(ynabTransactionIds: string[]): Promise<ApproveBatchResponse> {
  return (await send({ type: "APPROVE_BATCH", ynabTransactionIds })) as ApproveBatchResponse;
}

/** Subscribe to backfill broadcasts: each progress event, then how the run
 *  ended. Returns an unsubscribe fn. */
export function onBackfillUpdate(
  onProgress: (event: BackfillProgress) => void,
  onEnded: (outcome: BackfillOutcome) => void,
): () => void {
  const listener = (msg: unknown) => {
    const message = msg as MessageBroadcast | null | undefined;
    if (message?.type === "BACKFILL_PROGRESS") onProgress(message.event);
    else if (message?.type === "BACKFILL_ENDED") onEnded(message.outcome);
  };
  browser.runtime.onMessage.addListener(listener);
  return () => browser.runtime.onMessage.removeListener(listener);
}
