/**
 * What a save toast should say about finished-goods stock after an edit of a wholesale
 * order's lines. On a delivered order the server moves stock by what the lines now take
 * and answers with stockMoved (+ came back to the shelf, - left it) and stockWarnings
 * (a product now below zero, which is allowed, as it is on a delivery). Undefined when
 * there is nothing to say, which is every edit of an order not yet delivered.
 */
export function stockMovedNote(data: any): string | undefined {
  const moved: Array<{ name: string; quantity: number }> = Array.isArray(data?.stockMoved) ? data.stockMoved : [];
  const warnings: string[] = Array.isArray(data?.stockWarnings) ? data.stockWarnings : [];
  const parts: string[] = [];
  if (moved.length) {
    parts.push(`Shelf stock adjusted to match: ${moved.map((m) => `${m.name} ${m.quantity > 0 ? "+" : ""}${m.quantity}`).join(", ")}.`);
  }
  if (warnings.length) parts.push(`Stock heads-up: ${warnings.join(" · ")}`);
  return parts.length ? parts.join(" ") : undefined;
}
