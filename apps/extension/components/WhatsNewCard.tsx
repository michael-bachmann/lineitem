import type { ReactNode } from "react";
import { Icon } from "@lineitem/ui";

/**
 * Release notes per store version, behavior-led — each line says what the user
 * can now do, not what changed inside. A line per change, three max; one
 * semibold key phrase per card. Only the entry matching the running manifest
 * version ever shows (see lib/whats-new), so old entries are history and can
 * be pruned freely.
 */
export const WHATS_NEW: Record<string, ReactNode[]> = {
  "1.5.0": [
    <>
      The category picker now keeps your{" "}
      <b className="font-semibold text-text">most-used categories</b> at the top, and items that
      still need a category are listed first.
    </>,
    <>Target refunds now look back further, so returns from older orders can match.</>,
    <>
      Card payments that YNAB marks as transfers stay out of your queue, and a finished sync no
      longer closes your window when its tab is the last one open.
    </>,
  ],
  "1.4.2": [
    <>
      When Target asks you to{" "}
      <b className="font-semibold text-text">confirm you&apos;re not a bot</b>, lineitem now stops
      and tells you, so you can finish the check and sync again.
    </>,
    <>Target orders are now read at a gentler pace, so Target syncs take a little longer.</>,
    <>
      Amazon purchases later refunded in full now match and split, and long transaction lists read
      more reliably.
    </>,
  ],
  "1.4.1": [
    <>
      Amazon syncing works again with Amazon&apos;s{" "}
      <b className="font-semibold text-text">redesigned transactions page</b>.
    </>,
    <>Amazon grocery orders with promotions now read without erroring.</>,
  ],
  "1.4.0": [
    <>
      Target purchases you made <b className="font-semibold text-text">in the store</b> now match
      their receipt and split by item, the same as online orders.
    </>,
    <>In-store returns match back to the purchase they came from.</>,
  ],
  "1.3.0": [
    <>
      Approving a split now takes you{" "}
      <b className="font-semibold text-text">straight to the next transaction</b> — no trip back
      to the queue between reviews.
    </>,
  ],
  "1.2.0": [
    <>
      Your queue now also picks up <b className="font-semibold text-text">approved transactions</b>{" "}
      that never got a category.
    </>,
    <>Approving everything to one category now writes the item-list memo that splits already got.</>,
    <>Amazon grocery orders with partly out-of-stock items now read without erroring.</>,
  ],
  "1.1.0": [
    <>
      You can now <b className="font-semibold text-text">switch budgets</b> in Settings — and
      each one keeps its own learning, ready when you switch back.
    </>,
    <>Connecting now uses the budget you pick during YNAB approval, not just your first one.</>,
    <>Amazon refunds now match back to their original orders more reliably.</>,
  ],
};

interface WhatsNewCardProps {
  /** Running manifest version, shown in the chip. */
  version: string;
  notes: ReactNode[];
  /** Persist the version as seen and hide the card. */
  onDismiss: () => void;
}

/** One-time release-notes card, shown at the top of the queue after an update
 *  until dismissed. CoffeeCard's anatomy with notes as the payload and no CTA. */
export default function WhatsNewCard({ version, notes, onDismiss }: WhatsNewCardProps) {
  return (
    <div
      role="status"
      className="relative flex flex-col gap-3 rounded-card border border-line bg-surface p-[15px] shadow-card"
    >
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss"
        className="absolute right-[10px] top-[10px] flex h-[26px] w-[26px] items-center justify-center rounded-control text-faint hover:bg-surface-3 hover:text-muted"
      >
        <Icon.x aria-hidden width={15} height={15} />
      </button>
      <div className="flex items-center gap-[11px]">
        <span className="flex h-[38px] w-[38px] flex-none items-center justify-center rounded-control bg-brand-weak text-brand">
          {/* sparkle's glyph sits ~2 units high in its viewBox; nudge to optical center. */}
          <Icon.sparkle aria-hidden width={20} height={20} className="translate-y-[1.5px]" />
        </span>
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[15px] font-bold tracking-[-0.018em] text-text">What’s new</span>
          <span className="rounded-pill border border-line bg-surface-3 px-[9px] py-[2px] text-[11.5px] font-semibold text-muted">
            v{version}
          </span>
        </div>
      </div>
      <ul className="m-0 flex list-none flex-col gap-[7px] p-0">
        {notes.map((note, i) => (
          <li
            key={i}
            className="relative pl-[15px] text-[12.5px] leading-[1.45] text-muted [text-wrap:pretty]"
          >
            <span
              aria-hidden
              className="absolute left-px top-[6.5px] h-[5px] w-[5px] rounded-full bg-brand"
            />
            {note}
          </li>
        ))}
      </ul>
    </div>
  );
}
