import { describe, expect, it } from "vitest";
import { groupCategories } from "./CategorySelect";
import type { Category } from "@/lib/types";

const cats: Category[] = [
  { id: "1", name: "Groceries", groupName: "Frequent" },
  { id: "2", name: "Dining Out", groupName: "Frequent" },
  { id: "3", name: "Rent", groupName: "Monthly" },
];

describe("groupCategories", () => {
  it("groups by groupName, preserving first-seen order", () => {
    const g = groupCategories(cats, "");
    expect(g.map((x) => x.group)).toEqual(["Frequent", "Monthly"]);
    expect(g[0]!.items.map((c) => c.name)).toEqual(["Groceries", "Dining Out"]);
  });

  it("filters by name case-insensitively and drops now-empty groups", () => {
    const g = groupCategories(cats, "REN");
    expect(g).toHaveLength(1);
    expect(g[0]!.group).toBe("Monthly");
    expect(g[0]!.items[0]!.name).toBe("Rent");
  });

  it("matches on substring, not just prefix", () => {
    const g = groupCategories(cats, "out");
    expect(g.flatMap((x) => x.items).map((c) => c.name)).toEqual(["Dining Out"]);
  });

  it("treats a whitespace-only query as empty (returns everything)", () => {
    expect(groupCategories(cats, "   ")).toHaveLength(2);
  });

  it("returns an empty array when nothing matches", () => {
    expect(groupCategories(cats, "zzz")).toEqual([]);
  });
});

describe("groupCategories — most used", () => {
  const used: Category[] = [
    { id: "1", name: "Groceries", groupName: "Frequent", useCount: 40 },
    { id: "2", name: "Dining Out", groupName: "Frequent", useCount: 0 },
    { id: "3", name: "Rent", groupName: "Monthly" },
    { id: "4", name: "Household Goods", groupName: "Non-Monthly", useCount: 25 },
    { id: "5", name: "Home Decor", groupName: "Non-Monthly", useCount: 2 },
    { id: "6", name: "Home Maintenance", groupName: "Non-Monthly", useCount: 9 },
  ];
  const names = (g: { items: Category[] } | undefined) => g?.items.map((c) => c.name);

  it("pins used categories first, most used on top, leaving the groups complete", () => {
    const g = groupCategories(used, "");
    expect(g.map((x) => x.group)).toEqual(["Most used", "Frequent", "Monthly", "Non-Monthly"]);
    expect(names(g[0])).toEqual(["Groceries", "Household Goods", "Home Maintenance", "Home Decor"]);
    expect(names(g[1])).toEqual(["Groceries", "Dining Out"]);
    expect(names(g[3])).toEqual(["Household Goods", "Home Decor", "Home Maintenance"]);
  });

  it("lists a match once while filtering — pinned, not repeated under its group", () => {
    const g = groupCategories(used, "ho");
    expect(g.map((x) => x.group)).toEqual(["Most used"]);
    expect(names(g[0])).toEqual(["Household Goods", "Home Maintenance", "Home Decor"]);
  });

  it("keeps never-used matches under their group while filtering", () => {
    const g = groupCategories(used, "o");
    expect(names(g[0])).toEqual(["Groceries", "Household Goods", "Home Maintenance", "Home Decor"]);
    expect(g.slice(1).map((x) => [x.group, names(x)])).toEqual([["Frequent", ["Dining Out"]]]);
  });

  it("pins at most five", () => {
    const many: Category[] = Array.from({ length: 8 }, (_, i) => ({
      id: `m${i}`,
      name: `Cat ${i}`,
      groupName: "G",
      useCount: i + 1,
    }));
    expect(names(groupCategories(many, "")[0])).toEqual(["Cat 7", "Cat 6", "Cat 5", "Cat 4", "Cat 3"]);
  });
});
