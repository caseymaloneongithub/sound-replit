/**
 * A material's title carries its category before a colon: "Packaging:Case Box",
 * "Ingredients:Tea - Earl Grey Rose". The Materials page, the count sheet and the
 * count entry all read it this way, so they name, group and order a material alike.
 */
export const UNCATEGORIZED = "Uncategorized";

export function splitTitle(title: string): { category: string; name: string } {
  const idx = title.indexOf(":");
  if (idx === -1) return { category: UNCATEGORIZED, name: title };
  return { category: title.slice(0, idx).trim(), name: title.slice(idx + 1).trim() };
}

/** "Tea - Earl Grey Rose" sits with the other teas; a name with no dash stands on its own. */
const clusterOf = (name: string) => {
  const i = name.indexOf(" - ");
  return i === -1 ? name : name.slice(0, i);
};

export type GroupedMaterial<M> = {
  material: M;
  name: string;
  /** The first of a new run within its category: teas after spices, stickers after cans. */
  newCluster: boolean;
};
export type MaterialGroup<M> = { category: string; rows: GroupedMaterial<M>[] };

/**
 * Materials under their categories, in the order given. The server hands them over by
 * title, which is the Materials page's order and keeps a category together; the count
 * sheet and the count entry use this one grouping, so a number written on the sheet is
 * typed in at the same place on the screen.
 */
export function groupMaterials<M extends { title: string; isActive: boolean }>(materials: M[], withInactive: boolean): MaterialGroup<M>[] {
  const groups: MaterialGroup<M>[] = [];
  for (const material of materials) {
    if (!material.isActive && !withInactive) continue;
    const { category, name } = splitTitle(material.title);
    let group = groups.find((g) => g.category === category);
    if (!group) groups.push((group = { category, rows: [] }));
    const prev = group.rows[group.rows.length - 1];
    group.rows.push({ material, name, newCluster: !!prev && clusterOf(prev.name) !== clusterOf(name) });
  }
  return groups;
}
