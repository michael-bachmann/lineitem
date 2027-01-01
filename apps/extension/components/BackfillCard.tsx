import { useEffect, useState } from "react";
import {
  cancelBackfill,
  getBackfillStatus,
  onBackfillUpdate,
  openRetailer,
  startBackfill,
} from "@/lib/messaging";
import type { BackfillOutcome } from "@/lib/types";
import { BackfillCardView, type BackfillUiState } from "./BackfillCardView";

/** Date 12 months before today, formatted YYYY-MM-DD. The Date constructor
 *  handles month-underflow (month: -1 → previous December) so no mutation. */
function defaultFromDate(): string {
  const now = new Date();
  const past = new Date(now.getFullYear(), now.getMonth() - 12, now.getDate());
  return past.toISOString().slice(0, 10);
}

function endState(outcome: BackfillOutcome): BackfillUiState {
  // Aborted (user cancel or a plan switch) — reset quietly, no error card.
  if ("canceled" in outcome) return { kind: "idle" };
  if ("error" in outcome) return { kind: "error", message: outcome.error };
  return { kind: "done", result: outcome.result };
}

interface BackfillCardProps {
  /** Fires whenever the internal UI state changes — lets a parent gate its own
   *  controls (e.g. disable an onboarding Continue button while running). */
  onStateChange?: (state: BackfillUiState) => void;
}

/** Container: owns the backfill state machine + IO (start/cancel + the
 *  background's broadcasts); renders the presentational BackfillCardView. The
 *  run itself lives in the background, so a card that mounts mid-run picks it
 *  up and follows it like the card that started it. */
export default function BackfillCard({ onStateChange }: BackfillCardProps = {}) {
  const [state, setState] = useState<BackfillUiState>({ kind: "checking" });

  useEffect(() => {
    onStateChange?.(state);
  }, [state, onStateChange]);

  useEffect(() => {
    // Subscribe before asking, so nothing is missed in between. Once a broadcast
    // has landed the later ones will too, so the status reply only counts while
    // nothing has moved the card off "checking" — a late one can't undo anything.
    const unsubscribe = onBackfillUpdate(
      (progress) => setState({ kind: "running", progress }),
      (outcome) => setState(endState(outcome)),
    );
    const settle = (next: BackfillUiState) =>
      setState((prev) => (prev.kind === "checking" ? next : prev));
    getBackfillStatus().then(
      ({ progress }) => settle(progress ? { kind: "running", progress } : { kind: "idle" }),
      () => settle({ kind: "idle" }),
    );
    return unsubscribe;
  }, []);

  async function start(retailers?: string[]) {
    setState({ kind: "running", progress: { status: "preparing" } });
    try {
      // How the run ends arrives as a broadcast, always after its last progress
      // event. The reply matters when no run started, so none is coming.
      const res = await startBackfill(defaultFromDate(), retailers);
      if ("error" in res) setState(endState(res));
    } catch (e) {
      setState({ kind: "error", message: e instanceof Error ? e.message : "Backfill failed" });
    }
  }

  async function cancel() {
    const { running } = await cancelBackfill();
    // Nothing was running: the background was stopped mid-run, so no end is
    // coming either.
    if (!running) setState((prev) => (prev.kind === "running" ? { kind: "idle" } : prev));
  }

  return (
    <BackfillCardView
      state={state}
      onStart={start}
      onCancel={cancel}
      onOpenRetailer={(retailer, url) => void openRetailer(retailer, url)}
    />
  );
}
