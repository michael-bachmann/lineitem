import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { CategorySelect } from "./CategorySelect";
import type { Category } from "@/lib/types";

const CATEGORIES: Category[] = [
  { id: "g1", name: "Groceries", groupName: "Frequent" },
  { id: "g2", name: "Dining Out", groupName: "Frequent" },
  { id: "g3", name: "Coffee Shops", groupName: "Frequent" },
  { id: "g4", name: "Gas & Fuel", groupName: "Frequent" },
  { id: "m1", name: "Rent", groupName: "Monthly Bills" },
  { id: "m2", name: "Electric", groupName: "Monthly Bills" },
  { id: "m3", name: "Internet", groupName: "Monthly Bills" },
  { id: "n1", name: "Household Goods", groupName: "Non-Monthly" },
  { id: "n2", name: "Auto Maintenance", groupName: "Non-Monthly" },
  { id: "n3", name: "Gifts", groupName: "Non-Monthly" },
  { id: "f1", name: "Vacation", groupName: "Just for Fun" },
  { id: "f2", name: "Hobbies", groupName: "Just for Fun" },
];

// Use counts as GET_CATEGORIES fills them in — drives the pinned "Most used" section.
const USE_COUNTS: Record<string, number> = { g1: 42, n1: 31, g3: 12, n3: 9, f2: 4, m2: 1 };
const USED_CATEGORIES = CATEGORIES.map((c) => ({ ...c, useCount: USE_COUNTS[c.id] ?? 0 }));

function Demo({
  initial = null,
  needs = false,
  categories = CATEGORIES,
}: {
  initial?: string | null;
  needs?: boolean;
  categories?: Category[];
}) {
  const [value, setValue] = useState<string | null>(initial);
  return <CategorySelect categories={categories} value={value} onChange={setValue} needs={needs} />;
}

const meta = {
  title: "Primitives/CategorySelect",
  component: CategorySelect,
  // In the app this sits inside a white item card, not on the bare page canvas —
  // render it that way so the trigger reads with real contrast.
  decorators: [
    (Story) => (
      <div className="rounded-card border border-line bg-surface p-4 shadow-card" style={{ width: 360 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof CategorySelect>;
export default meta;
type Story = StoryObj;

export const Empty: Story = { render: () => <Demo /> };
export const Selected: Story = { render: () => <Demo initial="n1" /> };
export const NeedsCategory: Story = { render: () => <Demo needs /> };

// Opens the popover so the filter + grouped list + keyboard nav are visible.
export const Open: Story = {
  render: () => <Demo initial="n1" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Category" }));
    await expect(canvas.getByRole("listbox")).toBeInTheDocument();
  },
};

// With use counts: the top five are pinned above the groups, and still listed in them.
export const MostUsed: Story = {
  render: () => <Demo categories={USED_CATEGORIES} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Category" }));
    await expect(canvas.getAllByRole("option", { name: "Groceries" })).toHaveLength(2);
  },
};

// Trigger sits near the viewport bottom → opening flips the popover upward.
export const NearBottomEdge: Story = {
  render: () => (
    <div style={{ display: "flex", height: "88vh", alignItems: "flex-end" }}>
      <Demo />
    </div>
  ),
};
