/**
 * A material's title carries its category before a colon: "Packaging:Case Box",
 * "Ingredients:Tea - Earl Grey Rose". The Materials page and the count sheet both
 * read it this way, so they name and group a material alike.
 */
export const UNCATEGORIZED = "Uncategorized";

export function splitTitle(title: string): { category: string; name: string } {
  const idx = title.indexOf(":");
  if (idx === -1) return { category: UNCATEGORIZED, name: title };
  return { category: title.slice(0, idx).trim(), name: title.slice(idx + 1).trim() };
}
