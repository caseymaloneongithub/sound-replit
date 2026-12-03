/**
 * The materials count sheet: a page to print and carry round the shelves (owner,
 * 2026-12-02: "I want a printout for staff to take and do an inventory audit of
 * materials"). It lists the materials in the order the Materials page does, so the
 * numbers written on it are typed back in with Count, going down that page.
 *
 * What the system has is left off unless it's switched on: a count written beside the
 * expected figure tends to come out agreeing with it.
 */
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { ArrowLeft, Loader2, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { splitTitle } from "@/lib/material-title";
import type { Material } from "@shared/schema";

type SheetRow = { id: string; name: string; unit: string; stock: number; isActive: boolean; newCluster: boolean };
type SheetGroup = { category: string; rows: SheetRow[] };

const num = (v: string | number | null | undefined) => {
  const x = typeof v === "number" ? v : parseFloat(v ?? "0");
  return Number.isFinite(x) ? x : 0;
};

/** "Tea - Earl Grey Rose" sits with the other teas; a name with no dash stands on its own. */
const clusterOf = (name: string) => {
  const i = name.indexOf(" - ");
  return i === -1 ? name : name.slice(0, i);
};

/** The list arrives by title, which is the Materials page's order and keeps a category together. */
function groupsOf(materials: Material[], withInactive: boolean): SheetGroup[] {
  const groups: SheetGroup[] = [];
  for (const m of materials) {
    if (!m.isActive && !withInactive) continue;
    const { category, name } = splitTitle(m.title);
    let group = groups.find((g) => g.category === category);
    if (!group) groups.push((group = { category, rows: [] }));
    const prev = group.rows[group.rows.length - 1];
    group.rows.push({
      id: m.id,
      name,
      unit: m.unit,
      stock: num(m.stock),
      isActive: m.isActive,
      newCluster: !!prev && clusterOf(prev.name) !== clusterOf(name),
    });
  }
  return groups;
}

/** Lines for what staff find on the shelf that the list doesn't have. */
const SPARE_ROWS = 3;

// Plain CSS rather than utility classes: the page breaks, the repeated column headings
// and the ruled boxes are print behaviour, and they read better stated in one place.
const SHEET_CSS = `
  @page { margin: 0.5in; }
  @media print { html, body { background: #fff !important; } }
  .count-sheet { color: #000; font-family: var(--font-sans); }
  .count-sheet table { width: 100%; margin-top: 0.2in; border-collapse: separate; border-spacing: 0; table-layout: fixed; }
  .count-sheet thead { display: table-header-group; }
  .count-sheet tr { break-inside: avoid; page-break-inside: avoid; }
  /* Each box draws its own right and bottom rule, so every line sits inside the table
     and the outer edge prints square. */
  .count-sheet th, .count-sheet td {
    height: 0.34in; padding: 0 0.09in; border: 0 solid #222; border-right-width: 1px; border-bottom-width: 1px;
    font-size: 12.5px; font-weight: 400; text-align: left; vertical-align: middle; overflow: hidden;
  }
  .count-sheet tr > :first-child { border-left-width: 1px; }
  .count-sheet thead th {
    height: 0.28in; border-top-width: 1px;
    font-size: 10px; font-weight: 600; letter-spacing: 0.07em; text-transform: uppercase;
  }
  .count-sheet tr.group { break-after: avoid; page-break-after: avoid; }
  .count-sheet tr.group th {
    height: 0.4in; padding: 0 0 0.05in; border-left-width: 0; border-right-width: 0;
    font-size: 13.5px; font-weight: 700; vertical-align: bottom;
  }
  .count-sheet tbody.spare { break-inside: avoid; page-break-inside: avoid; }
  .count-sheet tr.cluster td { border-top-width: 1px; }
  .count-sheet .figure { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .count-sheet .counted { text-align: right; font-size: 11px; color: #333; white-space: nowrap; }
  .count-sheet .tag { margin-left: 0.5em; font-size: 10px; color: #444; }
`;

function WriteIn({ label }: { label: string }) {
  return (
    <div className="flex items-end gap-2">
      <span className="whitespace-nowrap">{label}</span>
      <span className="h-6 flex-1 border-b border-black" />
    </div>
  );
}

export default function MaterialCountSheet() {
  const [showSystem, setShowSystem] = useState(false);
  const [withInactive, setWithInactive] = useState(false);
  const { data: materials = [], isLoading, isError, dataUpdatedAt } = useQuery<Material[]>({
    queryKey: ["/api/materials"],
    // The sheet is printed from what's on screen, so it opens on the list as it is now.
    staleTime: 0,
  });

  // The browser prints the page's title along the top and offers it as a PDF's file name.
  useEffect(() => {
    const before = document.title;
    document.title = "Materials count sheet";
    return () => {
      document.title = before;
    };
  }, []);

  const groups = useMemo(() => groupsOf(materials, withInactive), [materials, withInactive]);
  const inactiveCount = useMemo(() => materials.filter((m) => !m.isActive).length, [materials]);
  const asOf = dataUpdatedAt
    ? new Date(dataUpdatedAt).toLocaleString("en-US", {
        weekday: "short", month: "short", day: "numeric", year: "numeric",
        hour: "numeric", minute: "2-digit", timeZoneName: "short",
      })
    : "";
  const columns = showSystem ? 4 : 3;

  return (
    <div className="min-h-screen bg-muted/40 print:bg-white">
      <style>{SHEET_CSS}</style>

      <div className="border-b bg-background print:hidden">
        <div className="mx-auto flex max-w-[8.5in] flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3">
          <Button variant="ghost" size="sm" className="-ml-2" asChild data-testid="link-back-to-materials">
            <Link href="/inventory/materials">
              <ArrowLeft className="mr-1.5 h-4 w-4" />Materials
            </Link>
          </Button>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={showSystem} onCheckedChange={setShowSystem} data-testid="switch-show-system" />
            Show what the system has
          </label>
          {inactiveCount > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <Switch checked={withInactive} onCheckedChange={setWithInactive} data-testid="switch-include-inactive" />
              Include inactive ({inactiveCount})
            </label>
          )}
          <Button className="ml-auto" onClick={() => window.print()} disabled={isLoading || isError} data-testid="button-print-count-sheet">
            <Printer className="mr-2 h-4 w-4" />Print
          </Button>
        </div>
      </div>

      <div
        className="count-sheet mx-auto my-6 w-full max-w-[8.5in] bg-white p-6 shadow-sm sm:p-[0.5in] print:m-0 print:max-w-none print:p-0 print:shadow-none"
        data-testid="count-sheet"
      >
        {isLoading ? (
          <div className="flex min-h-64 items-center justify-center">
            <Loader2 className="h-8 w-8 animate-spin" />
          </div>
        ) : isError ? (
          <p className="py-16 text-center text-sm">The materials didn't load. Reload this page.</p>
        ) : (
          <>
            <header>
              <div className="flex items-end justify-between gap-4">
                <div>
                  <div className="text-[11px] font-medium uppercase tracking-[0.08em]">Puget Sound Kombucha Co.</div>
                  <h1 className="text-2xl font-bold leading-tight">Materials count</h1>
                </div>
                <div className="text-right text-[11px]" data-testid="text-sheet-as-of">As of {asOf}</div>
              </div>
              <div className="mt-5 grid grid-cols-[2fr_1fr_1fr] gap-6 text-[13px]">
                <WriteIn label="Counted by" />
                <WriteIn label="Date" />
                <WriteIn label="Time" />
              </div>
            </header>

            <table>
              {/* Shares that come to whole pixels across a Letter page, so the rules print crisp. */}
              <colgroup>
                <col style={{ width: showSystem ? "33.75%" : "37.5%" }} />
                {showSystem && <col style={{ width: "17.5%" }} />}
                <col style={{ width: showSystem ? "18.75%" : "22.5%" }} />
                <col />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">Material</th>
                  {showSystem && <th scope="col" className="figure">System has</th>}
                  <th scope="col">Counted</th>
                  <th scope="col">Notes</th>
                </tr>
              </thead>
              {groups.map((group) => (
                <tbody key={group.category}>
                  <tr className="group">
                    <th colSpan={columns} scope="colgroup">{group.category}</th>
                  </tr>
                  {group.rows.map((row) => (
                    <tr key={row.id} className={row.newCluster ? "cluster" : undefined} data-testid={`sheet-row-${row.id}`}>
                      <td>
                        {row.name}
                        {!row.isActive && <span className="tag">inactive</span>}
                      </td>
                      {showSystem && <td className="figure">{row.stock.toLocaleString()} {row.unit}</td>}
                      <td className="counted">{row.unit}</td>
                      <td />
                    </tr>
                  ))}
                </tbody>
              ))}
              {/* Kept whole: a last page holding one empty line would be a wasted sheet. */}
              <tbody className="spare">
                <tr className="group">
                  <th colSpan={columns} scope="colgroup">Not on this list</th>
                </tr>
                {Array.from({ length: SPARE_ROWS }, (_, i) => (
                  <tr key={i}>
                    <td />
                    {showSystem && <td />}
                    <td />
                    <td />
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}
