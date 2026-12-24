/**
 * The tanks themselves (owner, 2026-11-16): each vessel drawn in its shape and filled to
 * its level in its flavor's color, and the dialog that records what went in, moved on or
 * came out. The Brewing tab shows the fermenters, the Production tab the brites and the
 * keg fridge (pages/tank-map.tsx).
 *
 * An empty tank says what it is good for (owner, 2026-11-22): clean, holding a flavor's
 * starter, or needing cleaning. The fridge holds half-barrels and sixtels (owner,
 * 2026-11-22), and from it kegs go to sale stock as sixtels.
 */
import { useEffect, useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowRightLeft, Droplets, FlaskConical, Loader2, PackageOpen, Pencil, Plus, Settings2, Tag, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { refreshStockViews } from "@/lib/stock-views";
import {
  FILL_OUTCOME_LABELS,
  KEG_GALLONS,
  KEG_SIZES,
  REMAINDER_GALLONS,
  SIXTELS_PER_HALF_BARREL,
  SMALL_POT_GALLONS,
  VESSEL_KIND_LABELS,
  VESSEL_SHAPES,
  VESSEL_SHAPE_LABELS,
  VESSEL_STATUS_LABELS,
  briteRoom,
  cleanCountWord,
  defaultVesselShape,
  isSmallPot,
  kegCountWord,
  kegGallons,
  packagesFromGallons,
  vesselKindWord,
  type CleanCount,
  type FillOutcome,
  type JoinOutcome,
  type KegSize,
  type Leaves,
  type TankAddition,
  type TankMapData,
  type TankMapFill,
  type TankMapVessel,
  type VesselShape,
} from "@shared/tank-map";
import {
  FLOOR_TASKS_URL,
  FlavorSelect,
  LeavesPicker,
  TANK_MAP_KEY,
  TOUCH,
  accentFor,
  agoWord,
  amountInWord,
  amountWord,
  briteTakes,
  dateWord,
  dayWord,
  daysSince,
  fromInput,
  gal,
  heldWord,
  inputDate,
  leavesChoice,
  leavesOptions,
  packagesWord,
  round,
  sinceWord,
  statusWord,
  todayInput,
} from "./shared";
import { ReadingForm, ReadingsList, latestReading, readingWord } from "./readings";

/** Starter is drawn as a little of its flavor at the bottom of the tank. */
const STARTER_LEVEL = 0.12;

/** Each shape as drawn: where the liquid sits, the vessel's outline, the hardware behind it and over it. */
const SHAPES: Record<VesselShape, { top: number; bottom: number; body: string; behind?: string; over?: string }> = {
  // A cylinder on a cone, standing on legs.
  conical: {
    top: 10,
    bottom: 130,
    body: "M22 26 Q22 10 50 10 Q78 10 78 26 L78 92 L50 130 L22 92 Z",
    behind: "M30 102 L18 136 M70 102 L82 136",
  },
  // An open pot: a rim, two handles, a flat bottom.
  pot: {
    top: 30,
    bottom: 126,
    body: "M20 24 L80 24 L80 118 Q80 126 72 126 L28 126 Q20 126 20 118 Z",
    behind: "M20 42 Q6 42 6 52 Q6 62 20 62 M80 42 Q94 42 94 52 Q94 62 80 62",
    over: "M15 24 L85 24",
  },
  // An IBC tote: the square tank in its cage, on a pallet, a cap on top and the valve below.
  tote: {
    top: 22,
    bottom: 118,
    body: "M18 22 H82 Q86 22 86 26 V114 Q86 118 82 118 H18 Q14 118 14 114 V26 Q14 22 18 22 Z",
    behind: "M42 22 V12 H58 V22 M46 118 V124 H54 V118 M10 124 H90 M10 134 H90 M14 124 V134 M50 124 V134 M86 124 V134",
    over: "M32 22 V118 M50 22 V118 M68 22 V118 M14 46 H86 M14 70 H86 M14 94 H86",
  },
};
const SHAPE_WORDS: Record<VesselShape, string> = { conical: "conical", pot: "pot", tote: "IBC tote" };

/** The silhouette of a vessel, filled to its level. */
function TankFigure({ shape, ratio, color, faint, small }: { shape: VesselShape; ratio: number; color: string | null; faint?: boolean; small?: boolean }) {
  const clipId = useId();
  const s = SHAPES[shape];
  const level = Math.max(0, Math.min(1, ratio));
  const y = s.bottom - (s.bottom - s.top) * level;
  return (
    <svg viewBox="0 0 100 140" className={`${small ? "h-20" : "h-28"} w-auto text-foreground`} aria-hidden="true">
      <defs>
        <clipPath id={clipId}>
          <path d={s.body} />
        </clipPath>
      </defs>
      {s.behind && <path d={s.behind} stroke="currentColor" strokeOpacity="0.35" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" fill="none" />}
      <path d={s.body} fill="currentColor" fillOpacity="0.06" />
      {color && level > 0 && (
        <g clipPath={`url(#${clipId})`}>
          <rect x="0" y={y} width="100" height={s.bottom - y + 2} fill={color} fillOpacity={faint ? "0.55" : "0.85"} />
          <rect x="0" y={y} width="100" height="3" fill="#ffffff" fillOpacity="0.35" />
        </g>
      )}
      {s.over && <path d={s.over} stroke="currentColor" strokeOpacity="0.3" strokeWidth="2" strokeLinecap="round" fill="none" />}
      <path d={s.body} fill="none" stroke="currentColor" strokeOpacity="0.5" strokeWidth="2.5" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * A tank as it stands. `small` is for the small pots' row (owner, 2026-12-10; pages/tank-map.tsx):
 * they stand three to a row under the fermenters, so the figure and the type are a size down
 * and the lines are kept short enough to read at that width.
 *
 * A fermenter says how many batches it has had since it was cleaned (owner, 2026-12-11:
 * "cleaning a fermenter probably takes an hour, maybe 90 minutes ... We should do it anyway
 * every 4th batch or so. We might want to display how many batches have gone in since
 * cleaning"), in amber once it has had `cleanEvery`. The small pots and the brites don't:
 * "Cleaning a brite tank isn't a lot of time".
 */
export function TankCard({ vessel, onOpen, small = false, cleanEvery }: { vessel: TankMapVessel; onOpen: () => void; small?: boolean; cleanEvery?: number }) {
  const fill = vessel.fills[0];
  const cleaning = cleaningShown(vessel);
  const cleanDue = !!cleaning && cleanEvery !== undefined && cleaning.batches >= cleanEvery;
  // Room for the longest case, so every tile in a row is the same height whatever is in it.
  const textBlock = small ? "min-h-[4.75rem]" : "min-h-[5.25rem]";
  const color = fill ? accentFor(fill.flavorName) : null;
  const ratio = fill && fill.volumeGal !== null && vessel.capacityGal ? fill.volumeGal / vessel.capacityGal : fill ? 1 : 0;
  const brewed = fill ? fill.brewedAt ?? fill.filledAt : null;
  const shape = vessel.shape ?? defaultVesselShape(vessel.kind, vessel.capacityGal);
  // An empty tank shows what it is good for; one holding starter wears that flavor, dashed.
  const starterColor = !fill && vessel.status === "starter" && vessel.starterFlavorName ? accentFor(vessel.starterFlavorName) : null;
  const status = fill ? null : statusWord(vessel);
  const last = fill ? latestReading(fill) : null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`flex h-full w-full flex-col items-center rounded-xl border-2 bg-card ${small ? "p-2.5" : "p-3"} text-left shadow-sm transition hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${starterColor ? "border-dashed" : ""}`}
      style={{ borderColor: color ?? starterColor ?? undefined }}
      data-testid={`vessel-${vessel.id}`}
    >
      <div className="flex w-full items-baseline justify-between gap-2">
        <span className="text-base font-semibold">{vessel.name}</span>
        <span className="text-xs text-muted-foreground">{vessel.capacityGal ? gal(vessel.capacityGal) : VESSEL_KIND_LABELS[vessel.kind]}</span>
      </div>
      <TankFigure shape={shape} ratio={fill ? ratio : starterColor ? STARTER_LEVEL : 0} color={color ?? starterColor} faint={!fill} small={small} />
      {/* The text block has room for the longest case (name, amount, when, the last reading), so
          every tile is the same height whatever is in it, and an empty one lines up with a full one. */}
      {fill ? (
        <div className={`${textBlock} w-full text-center`}>
          <div className={`truncate ${small ? "text-base" : "text-lg"} font-semibold leading-tight`} style={{ color: color ?? undefined }}>{fill.flavorName}</div>
          <div className="truncate text-sm">
            {fill.volumeGal !== null ? gal(fill.volumeGal) : ""}
            {vessel.kind === "brite" && fill.volumeGal !== null && <span className="text-muted-foreground"> · ≈ {round(packagesFromGallons(fill.volumeGal).cases)} cases</span>}
          </div>
          <div className="mt-1 truncate text-xs text-muted-foreground">
            {vessel.kind === "fermenter"
              ? `${small ? "" : "Brewed "}${dateWord(fill.filledAt)} · ${dayWord(daysSince(fill.filledAt))}`
              // A brite that has had more of its flavor added says when, in place of the brew
              // date: it holds two. Short enough for the tile; the tank's own dialog has the rest.
              : fill.added.length
                ? `In ${dateWord(fill.filledAt)} · more ${dateWord(fill.added[fill.added.length - 1].at)}`
              : brewed && brewed !== fill.filledAt
                ? `In ${dateWord(fill.filledAt)} · brewed ${dateWord(brewed)}`
                : `In since ${dateWord(fill.filledAt)} · ${dayWord(daysSince(fill.filledAt))}`}
          </div>
          <div className="truncate text-xs text-muted-foreground" data-testid={`reading-${vessel.id}`}>{last ? readingWord(last) : "No readings yet"}</div>
        </div>
      ) : (
        <div className={`flex ${textBlock} w-full flex-col items-center justify-center text-center`} data-testid={`status-${vessel.id}`}>
          {vessel.status === "starter" ? (
            // A small tile lets "Hummingbrew starter" run onto a second line rather than cut it off.
            <div className={`max-w-full font-semibold leading-tight ${small ? "text-sm" : "truncate text-base"}`} style={{ color: starterColor ?? undefined }}>{status}</div>
          ) : vessel.status === "clean" ? (
            <div className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">{status}</div>
          ) : vessel.status === "needs_cleaning" ? (
            <div className="text-sm font-semibold text-amber-700 dark:text-amber-400">{status}</div>
          ) : (
            <div className="text-sm font-medium text-muted-foreground">Empty</div>
          )}
          {small && vessel.status && vessel.statusAt ? (
            // On a small tile the amount and the date each get a line, so neither is cut short.
            <div className="max-w-full text-xs text-muted-foreground">
              {vessel.status === "starter" && vessel.starterGal ? <div>{gal(vessel.starterGal)}</div> : null}
              <div className="truncate">{sinceWord(vessel.statusAt)}</div>
            </div>
          ) : (
            <div className="max-w-full truncate text-xs text-muted-foreground">
              {vessel.status && vessel.statusAt
                ? `${vessel.status === "starter" && vessel.starterGal ? `${gal(vessel.starterGal)} · ` : ""}${sinceWord(vessel.statusAt)}`
                : vessel.status ? "" : "No status yet"}
            </div>
          )}
        </div>
      )}
      {cleaning && (
        <div className={`mt-1 w-full truncate border-t pt-1 text-center text-xs ${cleanDue ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`} data-testid={`cleaning-${vessel.id}`}>
          {cleanCountWord(cleaning)}
        </div>
      )}
    </button>
  );
}

/** The count a tank shows: the fermenters', not the small pots' or the brites'. */
const cleaningShown = (vessel: TankMapVessel): CleanCount | null => (vessel.kind === "fermenter" && !isSmallPot(vessel) ? vessel.sinceCleaning : null);

/** The count in a sentence, with what it is counted from, for the tank's dialog. */
function cleaningSentence(c: CleanCount, cleanEvery: number): string {
  const n = c.batches;
  const batches = n === 1 ? "1 batch" : `${n} batches`;
  const on = c.since ? ` on ${dateWord(c.since)}` : "";
  const counted = c.from === "cleaned"
    ? n === 0 ? `Cleaned${on}, and no batch since.` : `${batches} since it was cleaned${on}.`
    : c.from === "flavor"
      ? `${batches} since it changed flavor${on}, which counts as its last cleaning.`
      : n === 0 ? "No batches on the map yet." : `At least ${batches} since it was cleaned. No cleaning is on record: an admin can set the day in this tank's settings.`;
  return n >= cleanEvery ? `${counted} It is due a cleaning: fermenters are cleaned after ${cleanEvery}.` : counted;
}

/** Kegs of one size across the fridge's groups. */
const kegsOf = (vessel: TankMapVessel, size: KegSize) => vessel.fills.filter((f) => (f.kegSize ?? "half") === size).reduce((s, f) => s + (f.kegs ?? 0), 0);

type Shelf = { key: string; flavorName: string; size: KegSize; kegs: number };
/**
 * The fridge as its door would show it: one line per flavor and keg size, however many
 * times kegs of it went in. The dialog lists each time on its own, with its date.
 */
function kegShelves(vessel: TankMapVessel): Shelf[] {
  const shelves = new Map<string, Shelf>();
  for (const f of vessel.fills) {
    const size = f.kegSize ?? "half";
    const key = `${f.flavorId}:${size}`;
    const shelf = shelves.get(key);
    if (shelf) shelf.kegs += f.kegs ?? 0;
    else shelves.set(key, { key, flavorName: f.flavorName, size, kegs: f.kegs ?? 0 });
  }
  return Array.from(shelves.values());
}

export function FridgeCard({ vessel, onOpen }: { vessel: TankMapVessel; onOpen: () => void }) {
  const halves = kegsOf(vessel, "half");
  const sixths = kegsOf(vessel, "sixth");
  const gallons = halves * KEG_GALLONS.half + sixths * KEG_GALLONS.sixth;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex h-full min-h-[14rem] w-full flex-col rounded-2xl border-2 bg-card p-3 text-left shadow-sm transition hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid={`vessel-${vessel.id}`}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-base font-semibold">{vessel.name}</span>
        <span className="text-xs text-muted-foreground">kegs</span>
      </div>
      <div className="relative mt-2 flex-1 space-y-2 rounded-xl border bg-muted/30 p-2">
        <span className="absolute -left-1 top-1/2 h-10 w-1.5 -translate-y-1/2 rounded-full bg-foreground/30" aria-hidden="true" />
        {vessel.fills.length === 0 && <p className="p-2 text-sm text-muted-foreground">No kegs</p>}
        {kegShelves(vessel).map((s) => (
          <div key={s.key} className="flex flex-wrap items-baseline justify-between gap-x-2 rounded-md px-2 py-1.5 text-white shadow-sm" style={{ background: accentFor(s.flavorName) }}>
            <span className="truncate text-sm font-semibold">{s.flavorName}</span>
            <span className="shrink-0 text-xs opacity-95">{kegCountWord(s.kegs, s.size)}</span>
          </div>
        ))}
      </div>
      <div className="mt-2 text-xs text-muted-foreground" data-testid="text-fridge-total">
        {halves + sixths > 0
          ? `${[halves ? kegCountWord(halves, "half") : null, sixths ? kegCountWord(sixths, "sixth") : null].filter(Boolean).join(" · ")} · ${gal(gallons)}`
          : "Tap to add kegs"}
      </div>
    </button>
  );
}

/** Three brite tanks in an L: down the left, then along the bottom. */
export function lPosition(index: number, count: number): { gridColumn: number; gridRow: number } {
  const down = Math.max(1, Math.ceil((count + 1) / 2));
  return index < down ? { gridColumn: 1, gridRow: index + 1 } : { gridColumn: index - down + 2, gridRow: down };
}

export function Zone({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={className}>
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h2>
      {children}
    </section>
  );
}

// ─── The dialog: everything that can be recorded about one vessel ────────────────

type Mode = "view" | "fill" | "edit" | "move" | "empty" | "sale";
type Action = { method: string; url: string; body?: unknown; done: string; stock?: boolean };

/** An empty tank's status, and the three things it can be set to. */
function StatusControl({ vessel, flavors, pending, onSet }: {
  vessel: TankMapVessel;
  flavors: TankMapData["flavors"];
  pending: boolean;
  onSet: (body: Record<string, unknown>, done: string) => void;
}) {
  const [pickStarter, setPickStarter] = useState(false);
  const [flavorId, setFlavorId] = useState(vessel.starterFlavorId ?? "");
  const [starterGal, setStarterGal] = useState(vessel.starterGal ? String(vessel.starterGal) : "");
  const starterName = flavors.find((f) => f.id === flavorId)?.name;
  return (
    <div className="space-y-2 rounded-lg border p-3" data-testid="status-control">
      <div className="flex items-baseline justify-between gap-2">
        <Label>Status</Label>
        <span className="text-xs text-muted-foreground" data-testid="text-status-now">
          {vessel.status
            ? `${statusWord(vessel)}${vessel.status === "starter" && vessel.starterGal ? `, ${gal(vessel.starterGal)}` : ""}${vessel.statusAt ? `, ${sinceWord(vessel.statusAt)}` : ""}`
            : "Not set yet"}
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant={vessel.status === "clean" && !pickStarter ? "default" : "outline"} disabled={pending}
          onClick={() => onSet({ status: "clean" }, `${vessel.name} is clean`)} data-testid="status-clean">
          {VESSEL_STATUS_LABELS.clean}
        </Button>
        <Button type="button" variant={vessel.status === "needs_cleaning" && !pickStarter ? "default" : "outline"} disabled={pending}
          onClick={() => onSet({ status: "needs_cleaning" }, `${vessel.name} needs cleaning`)} data-testid="status-needs_cleaning">
          {VESSEL_STATUS_LABELS.needs_cleaning}
        </Button>
        <Button type="button" variant={vessel.status === "starter" || pickStarter ? "default" : "outline"} disabled={pending}
          onClick={() => setPickStarter(true)} data-testid="status-starter">
          {VESSEL_STATUS_LABELS.starter}
        </Button>
      </div>
      {pickStarter && (
        <div className="grid grid-cols-[minmax(0,1fr)_7rem_auto] items-end gap-2">
          <div className="space-y-1">
            <Label>Starter flavor</Label>
            <FlavorSelect value={flavorId} onChange={setFlavorId} flavors={flavors} testId="select-starter-flavor" className={TOUCH} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="starter-gal">Gallons</Label>
            <Input id="starter-gal" className={TOUCH} type="number" inputMode="decimal" step="any" min="0" value={starterGal} onChange={(e) => setStarterGal(e.target.value)} placeholder="if known" data-testid="input-starter-gal" />
          </div>
          <Button type="button" className={TOUCH} disabled={!flavorId || pending}
            onClick={() => onSet({ status: "starter", flavorId, starterGal: Number(starterGal) > 0 ? Number(starterGal) : null }, `${vessel.name} holds ${starterName ?? "its"} starter`)} data-testid="button-save-starter">
            Save
          </Button>
        </div>
      )}
    </div>
  );
}

function FillForm({ vessel, flavors, initial, lastGal, pending, onSubmit, onCancel }: {
  vessel: TankMapVessel;
  flavors: TankMapData["flavors"];
  initial: TankMapFill | null;
  /** What went into this vessel last time: offered for the next batch, before its full size. */
  lastGal?: number | null;
  pending: boolean;
  onSubmit: (body: Record<string, unknown>) => void;
  onCancel?: () => void;
}) {
  const isFridge = vessel.kind === "fridge";
  // A tank holding starter most likely takes that flavor next.
  const [flavorId, setFlavorId] = useState(initial?.flavorId ?? (vessel.status === "starter" ? vessel.starterFlavorId ?? "" : ""));
  const [date, setDate] = useState(initial ? inputDate(initial.filledAt) : todayInput());
  const [brewed, setBrewed] = useState(initial ? inputDate(initial.brewedAt) : "");
  const [amount, setAmount] = useState(
    initial ? String(isFridge ? initial.kegs ?? "" : initial.volumeGal ?? "") : isFridge ? "1" : String(lastGal ?? vessel.capacityGal ?? ""),
  );
  const [kegSize, setKegSize] = useState<KegSize>(initial?.kegSize ?? "half");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const n = Number(amount);
  const ok = !!flavorId && !!date && Number.isFinite(n) && n > 0;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok) return;
        onSubmit({
          flavorId,
          filledAt: fromInput(date),
          brewedAt: vessel.kind === "fermenter" ? undefined : fromInput(brewed) ?? null,
          ...(isFridge ? { kegs: n, kegSize } : { volumeGal: n }),
          notes: notes.trim() || null,
        });
      }}
    >
      <div className="space-y-1">
        <Label>Flavor</Label>
        <FlavorSelect value={flavorId} onChange={setFlavorId} flavors={flavors} className={TOUCH} />
      </div>
      {isFridge && (
        <div className="flex flex-wrap gap-2" data-testid="keg-size">
          {KEG_SIZES.map((s) => (
            <Button key={s} type="button" variant={kegSize === s ? "default" : "outline"} onClick={() => setKegSize(s)} data-testid={`keg-size-${s}`}>
              {s === "half" ? "Half-barrels" : "Sixtels"}
            </Button>
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <Label htmlFor="fill-amount">{isFridge ? "Kegs" : "Gallons"}</Label>
          <Input id="fill-amount" className={TOUCH} type="number" inputMode="decimal" step={isFridge ? "1" : "any"} min="0" value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="input-amount" />
          {!initial && !isFridge && lastGal && (
            <p className="text-xs text-muted-foreground" data-testid="text-last-fill">Last time {gal(lastGal)}{vessel.capacityGal ? `; holds ${gal(vessel.capacityGal)}` : ""}.</p>
          )}
        </div>
        <div className="space-y-1">
          <Label htmlFor="fill-date">{vessel.kind === "fermenter" ? "Brewed" : "Went in"}</Label>
          <Input id="fill-date" className={TOUCH} type="date" value={date} onChange={(e) => setDate(e.target.value)} data-testid="input-date" />
        </div>
      </div>
      {vessel.kind !== "fermenter" && (
        <div className="space-y-1">
          <Label htmlFor="fill-brewed">Brewed <span className="font-normal text-muted-foreground">(if you know it)</span></Label>
          <Input id="fill-brewed" className={TOUCH} type="date" value={brewed} onChange={(e) => setBrewed(e.target.value)} />
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor="fill-notes">Notes</Label>
        <Textarea id="fill-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      <div className="flex justify-end gap-2">
        {onCancel && <Button type="button" variant="ghost" className={TOUCH} onClick={onCancel}>Cancel</Button>}
        <Button type="submit" className={TOUCH} disabled={!ok || pending} data-testid="button-save-fill">
          {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {initial ? "Save" : isFridge ? "Add kegs" : `Fill ${vessel.name}`}
        </Button>
      </div>
    </form>
  );
}

function MoveForm({ fill, vessel, vessels, pending, onSubmit, onCancel }: {
  fill: TankMapFill;
  vessel: TankMapVessel;
  vessels: TankMapVessel[];
  pending: boolean;
  onSubmit: (body: Record<string, unknown>) => void;
  onCancel: () => void;
}) {
  // Into the fridge, an empty tank, or a brite that already holds this flavor, which it goes
  // in with (owner, 2026-12-23: "We should be able to add the same flavor to a brite that
  // contains kombucha already").
  const options = vessels.filter((v) => v.id !== vessel.id && (v.kind === "fridge" || v.fills.length === 0 || briteTakes(v, fill.flavorId)));
  // A fermenter's batch most likely goes on to a brite, an empty one before one it would be
  // added to; a small pot's, like a brite's, into kegs in the fridge.
  const toBrite = vessel.kind === "fermenter" && !isSmallPot(vessel);
  const preferred = (toBrite ? options.find((v) => v.kind === "brite" && v.fills.length === 0) : undefined)
    ?? options.find((v) => (toBrite ? v.kind === "brite" : v.kind === "fridge")) ?? options[0];
  const [toId, setToId] = useState(preferred?.id ?? "");
  const to = options.find((v) => v.id === toId);
  const toFridge = to?.kind === "fridge";
  const have = fill.volumeGal ?? (fill.kegs ?? 0) * kegGallons(fill.kegSize);
  // What the tank it goes to already holds, which it goes in with, and the room that leaves.
  const roomIn = (dest: TankMapVessel) => briteRoom({ capacityGal: dest.capacityGal }, dest.fills[0] ? { flavorId: dest.fills[0].flavorId, gallons: dest.fills[0].volumeGal ?? 0 } : null, fill.flavorId);
  const inTo = to && !toFridge ? to.fills[0] ?? null : null;
  const toRoom = to && !toFridge ? roomIn(to) : null;
  const defaultAmount = (dest: TankMapVessel | undefined) => (!dest || dest.kind === "fridge" ? "" : String(Math.min(have, roomIn(dest).room ?? have)));
  // The gallons follow the tank picked, all of it or as much as there is room for, until a
  // figure is typed. From then on picking another tank leaves the figure alone, as the
  // check-off of a drain does, and the line under the tank says when it doesn't fit.
  const [amountTyped, setAmountTyped] = useState<string | null>(null);
  const amount = amountTyped ?? defaultAmount(to);
  // Into the fridge it goes as half-barrels, sixtels, or both. A small pot's batch is offered
  // in sixtels (owner, 2026-12-10: the pots brew "Hummingbrew for 1/6 barrels").
  const inSixtels = isSmallPot(vessel);
  const kegsThatFit = (size: number) => String(Math.max(1, Math.floor(have / size + 1e-9)));
  const [halves, setHalves] = useState(inSixtels ? "0" : kegsThatFit(KEG_GALLONS.half));
  const [sixths, setSixths] = useState(inSixtels ? kegsThatFit(KEG_GALLONS.sixth) : "0");
  const [date, setDate] = useState(todayInput());
  const [notes, setNotes] = useState("");
  const n = Number(amount);
  const h = Number(halves) || 0;
  const s = Number(sixths) || 0;
  const movedGal = toFridge ? h * KEG_GALLONS.half + s * KEG_GALLONS.sixth : n;
  const remaining = have - movedGal;
  const countsOk = Number.isInteger(h) && Number.isInteger(s) && h >= 0 && s >= 0 && h + s > 0;
  // More than the brite has room for beside what it holds: said here, where the figure is typed.
  const overRoom = !!inTo && !!toRoom && toRoom.room !== null && Number.isFinite(n) && n > toRoom.room + REMAINDER_GALLONS;
  const amountOk = !!to && (toFridge ? countsOk : Number.isFinite(n) && n > 0) && movedGal <= have + REMAINDER_GALLONS && !overRoom;
  // What the tank it leaves is afterwards (owner, 2026-11-22: clean, holding starter, to be cleaned).
  const [picked, setPicked] = useState<Leaves | null>(null);
  const leavesList = leavesOptions(vessel, fill.flavorName, Number.isFinite(movedGal) ? remaining : 0);
  const leaves = leavesChoice(picked, leavesList, vessel);
  const ok = amountOk && leaves !== null;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok || !to) return;
        onSubmit({ toVesselId: to.id, movedAt: fromInput(date), ...(toFridge ? { kegs: h, sixtels: s } : { volumeGal: n }), leaves, notes: notes.trim() || null });
      }}
    >
      <div className="space-y-1">
        <Label>Move {fill.flavorName} to</Label>
        <Select value={toId} onValueChange={setToId}>
          <SelectTrigger className={TOUCH} data-testid="select-destination"><SelectValue placeholder="Where it went" /></SelectTrigger>
          <SelectContent>
            {options.map((v) => (
              <SelectItem key={v.id} value={v.id}>
                {v.name} · {vesselKindWord(v)}
                {v.kind !== "fridge" && v.fills[0] ? ` · ${heldWord(v)}` : v.capacityGal ? `, ${gal(v.capacityGal)}` : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {!options.length && <p className="text-sm text-destructive">Every other tank is full.</p>}
        {to && inTo && toRoom && (
          <p className={`text-sm ${overRoom ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`} data-testid="text-move-joins">
            {overRoom
              ? `${to.name} holds ${to.capacityGal ? gal(to.capacityGal) : "less"} and has ${gal(toRoom.held)} in it, so ${gal(Number((toRoom.room ?? 0).toFixed(1)))} more fits.`
              : `Goes in with the ${gal(toRoom.held)} of ${inTo.flavorName} already in ${to.name}${Number.isFinite(n) && n > 0 ? `: ${gal(Number((toRoom.held + n).toFixed(1)))} in it after` : ""}.`}
          </p>
        )}
      </div>
      <div className={`grid gap-3 ${toFridge ? "grid-cols-3" : "grid-cols-2"}`}>
        {toFridge ? (
          <>
            <div className="space-y-1">
              <Label htmlFor="move-halves">Half-barrels</Label>
              <Input id="move-halves" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={halves} onChange={(e) => setHalves(e.target.value)} data-testid="input-move-halves" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="move-sixths">Sixtels</Label>
              <Input id="move-sixths" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={sixths} onChange={(e) => setSixths(e.target.value)} data-testid="input-move-sixths" />
            </div>
          </>
        ) : (
          <div className="space-y-1">
            <Label htmlFor="move-amount">Gallons moved</Label>
            <Input id="move-amount" className={TOUCH} type="number" inputMode="decimal" step="any" min="0" value={amount} onChange={(e) => setAmountTyped(e.target.value)} data-testid="input-move-amount" />
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="move-date">On</Label>
          <Input id="move-date" className={TOUCH} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
      </div>
      {((have > 0 && movedGal > have + REMAINDER_GALLONS) || toFridge) && (
        <p className="text-sm text-muted-foreground">
          {have > 0 && movedGal > have + REMAINDER_GALLONS && `${vessel.name} only has ${gal(have)}. `}
          {toFridge && `That is ${gal(movedGal)}: a half-barrel is 15.5 gallons, a sixtel 5.16.`}
        </p>
      )}
      <LeavesPicker vessel={vessel} options={leavesList} value={leaves} onPick={setPicked} />
      <div className="space-y-1">
        <Label htmlFor="move-notes">Notes</Label>
        <Textarea id="move-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className={TOUCH} onClick={onCancel}>Cancel</Button>
        <Button type="submit" className={TOUCH} disabled={!ok || pending} data-testid="button-save-move">
          {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Move
        </Button>
      </div>
    </form>
  );
}

function EmptyForm({ fill, vessel, pending, onSubmit, onCancel }: {
  fill: TankMapFill;
  vessel: TankMapVessel;
  pending: boolean;
  onSubmit: (body: Record<string, unknown>) => void;
  onCancel: () => void;
}) {
  const isFridge = vessel.kind === "fridge";
  const choices: Exclude<FillOutcome, "moved" | "starter" | "sale" | JoinOutcome>[] = isFridge ? ["delivered", "used_as_starter", "dumped", "other"] : ["packaged", "dumped", "other"];
  const [outcome, setOutcome] = useState<Exclude<FillOutcome, "moved" | "starter" | "sale" | JoinOutcome>>(choices[0]);
  const have = isFridge ? fill.kegs ?? 0 : fill.volumeGal ?? 0;
  // Kegs are counted exactly; gallons get the same slack the server gives a remainder.
  const slack = isFridge ? 0 : REMAINDER_GALLONS;
  const [amount, setAmount] = useState(String(have));
  const [date, setDate] = useState(todayInput());
  const [notes, setNotes] = useState("");
  const n = Number(amount);
  const amountOk = Number.isFinite(n) && n > 0 && n <= have + slack;
  const remaining = have - n;
  // A tank says what it is afterwards; the fridge has no status.
  const [picked, setPicked] = useState<Leaves | null>(null);
  const leavesList = isFridge ? [] : leavesOptions(vessel, fill.flavorName, Number.isFinite(n) ? remaining : 0);
  const leaves = isFridge ? undefined : leavesChoice(picked, leavesList, vessel);
  const ok = amountOk && leaves !== null;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok) return;
        onSubmit({ outcome, emptiedAt: fromInput(date), ...(isFridge ? { kegs: n } : { volumeGal: n, leaves }), notes: notes.trim() || null });
      }}
    >
      <div className="flex flex-wrap gap-2">
        {choices.map((c) => (
          <Button key={c} type="button" variant={outcome === c ? "default" : "outline"} onClick={() => setOutcome(c)} data-testid={`outcome-${c}`}>
            {FILL_OUTCOME_LABELS[c]}
          </Button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <Label htmlFor="empty-amount">{isFridge ? "Kegs out" : "Gallons out"}</Label>
          <Input id="empty-amount" className={TOUCH} type="number" inputMode="decimal" step={isFridge ? "1" : "any"} min="0" value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="input-empty-amount" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="empty-date">On</Label>
          <Input id="empty-date" className={TOUCH} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
      </div>
      {isFridge ? (
        <p className="text-sm text-muted-foreground">
          {remaining > 0
            ? `${kegCountWord(Math.round(remaining), fill.kegSize)} stay${Math.round(remaining) !== 1 ? "" : "s"} in ${vessel.name}.`
            : n > have ? `${vessel.name} only has ${kegCountWord(have, fill.kegSize)} of these.` : "That is all of them."}
        </p>
      ) : (
        <>
          {(n > have + slack || (outcome === "packaged" && n > 0)) && (
            <p className="text-sm text-muted-foreground">
              {n > have + slack && `${vessel.name} only has ${gal(have)}. `}
              {outcome === "packaged" && n > 0 && `${packagesWord(n)}.`}
            </p>
          )}
          <LeavesPicker vessel={vessel} options={leavesList} value={leaves ?? null} onPick={setPicked} />
        </>
      )}
      <div className="space-y-1">
        <Label htmlFor="empty-notes">Notes</Label>
        <Textarea id="empty-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className={TOUCH} onClick={onCancel}>Cancel</Button>
        <Button type="submit" className={TOUCH} disabled={!ok || pending} data-testid="button-save-empty">
          {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{FILL_OUTCOME_LABELS[outcome]}
        </Button>
      </div>
    </form>
  );
}

/**
 * Kegs leave the fridge for sale stock (owner, 2026-11-22): sixtels as they are, or the
 * sixtels filled from half-barrels. The inventory gains the sixtels.
 */
function ToSaleForm({ fill, vessel, pending, onSubmit, onCancel }: {
  fill: TankMapFill;
  vessel: TankMapVessel;
  pending: boolean;
  onSubmit: (body: Record<string, unknown>, sixtels: number) => void;
  onCancel: () => void;
}) {
  const size: KegSize = fill.kegSize ?? "half";
  const have = fill.kegs ?? 0;
  const [kegs, setKegs] = useState(String(size === "sixth" ? have : 1));
  // A half-barrel fills three sixtels; fewer can be typed when one came up short.
  const [madeTyped, setMadeTyped] = useState<string | null>(null);
  const k = Number(kegs);
  const made = size === "sixth" ? k : madeTyped === null ? k * SIXTELS_PER_HALF_BARREL : Number(madeTyped);
  const [date, setDate] = useState(todayInput());
  const kegsOk = Number.isInteger(k) && k > 0 && k <= have;
  const madeOk = Number.isInteger(made) && made > 0 && (size === "sixth" || made <= k * SIXTELS_PER_HALF_BARREL);
  const ok = kegsOk && madeOk;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok) return;
        onSubmit({ kegs: k, sixtels: size === "half" ? made : undefined, at: date === todayInput() ? undefined : fromInput(date), notes: null }, made);
      }}
    >
      <div className={`grid gap-3 ${size === "half" ? "grid-cols-3" : "grid-cols-2"}`}>
        <div className="space-y-1">
          <Label htmlFor="sale-kegs">{size === "half" ? "Half-barrels used" : "Sixtels"}</Label>
          <Input id="sale-kegs" className={TOUCH} type="number" inputMode="numeric" step="1" min="1" value={kegs} onChange={(e) => setKegs(e.target.value)} data-testid="input-sale-kegs" />
        </div>
        {size === "half" && (
          <div className="space-y-1">
            <Label htmlFor="sale-made">Sixtels filled</Label>
            <Input id="sale-made" className={TOUCH} type="number" inputMode="numeric" step="1" min="1" value={madeTyped ?? String(Number.isFinite(k) ? k * SIXTELS_PER_HALF_BARREL : "")} onChange={(e) => setMadeTyped(e.target.value)} data-testid="input-sale-made" />
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="sale-date">On</Label>
          <Input id="sale-date" className={TOUCH} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
      </div>
      <p className="text-sm text-muted-foreground" data-testid="text-sale-summary">
        {!kegsOk
          ? `${vessel.name} has ${kegCountWord(have, size)} of these.`
          : !madeOk
            ? "A half-barrel fills three sixtels."
            : `Adds ${kegCountWord(made, "sixth")} of ${fill.flavorName} to sale stock. ${have - k > 0 ? `${kegCountWord(have - k, size)} stay${have - k === 1 ? "s" : ""} in the fridge.` : "That is all of them."}`}
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className={TOUCH} onClick={onCancel}>Cancel</Button>
        <Button type="submit" className={TOUCH} disabled={!ok || pending} data-testid="button-save-sale">
          {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}To sale stock
        </Button>
      </div>
    </form>
  );
}

function VesselSettings({ vessel, pending, onSubmit, onCancel }: {
  vessel: TankMapVessel;
  pending: boolean;
  onSubmit: (body: Record<string, unknown>) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(vessel.name);
  const [capacity, setCapacity] = useState(vessel.capacityGal === null ? "" : String(vessel.capacityGal));
  const [shape, setShape] = useState<VesselShape>(vessel.shape ?? defaultVesselShape(vessel.kind, vessel.capacityGal));
  // The day a fermenter was last cleaned, for a cleaning the map never heard of. Sent only when changed.
  const cleanedWas = inputDate(vessel.cleanedAt);
  const [cleaned, setCleaned] = useState(cleanedWas);
  const showCleaned = !!cleaningShown(vessel);
  const ok = name.trim().length > 0 && (vessel.kind === "fridge" || Number(capacity) > 0);
  return (
    <form
      className="space-y-3 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok) return;
        onSubmit({
          name: name.trim(),
          ...(vessel.kind === "fridge" ? {} : { capacityGal: Number(capacity), shape }),
          ...(showCleaned && cleaned !== cleanedWas ? { cleanedOn: cleaned || null } : {}),
        });
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <Label htmlFor="vessel-name">Name</Label>
          <Input id="vessel-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
        </div>
        {vessel.kind !== "fridge" && (
          <div className="space-y-1">
            <Label htmlFor="vessel-capacity">Size, gallons</Label>
            <Input id="vessel-capacity" type="number" inputMode="decimal" step="any" min="0" value={capacity} onChange={(e) => setCapacity(e.target.value)} />
          </div>
        )}
      </div>
      {vessel.kind !== "fridge" && (
        <div className="space-y-1">
          <Label>Drawn as</Label>
          <Select value={shape} onValueChange={(v) => setShape(v as VesselShape)}>
            <SelectTrigger data-testid="select-shape"><SelectValue /></SelectTrigger>
            <SelectContent>
              {VESSEL_SHAPES.map((s) => <SelectItem key={s} value={s}>{VESSEL_SHAPE_LABELS[s]}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}
      {showCleaned && (
        <div className="space-y-1">
          <Label htmlFor="vessel-cleaned">Last cleaned</Label>
          <Input id="vessel-cleaned" type="date" max={todayInput()} value={cleaned} onChange={(e) => setCleaned(e.target.value)} data-testid="input-vessel-cleaned" />
          <p className="text-xs text-muted-foreground">
            Its batches since cleaning are counted from this day. Marking it clean, or checking off a Clean task for it, sets the day.
          </p>
        </div>
      )}
      {vessel.kind === "fermenter" && (
        <p className="text-xs text-muted-foreground" data-testid="text-small-pot-rule">
          A fermenter under {SMALL_POT_GALLONS} gal is a small pot: it stands in its own row, and the production plan leaves it out.
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" disabled={!ok || pending}>Save vessel</Button>
      </div>
    </form>
  );
}

/** The latest lot added to a brite's fill, if any has been. */
const lastAdded = (f: TankMapFill): TankAddition | null => f.added[f.added.length - 1] ?? null;

function FillDetails({ fill, vessel }: { fill: TankMapFill; vessel: TankMapVessel }) {
  const color = accentFor(fill.flavorName);
  const brewed = fill.brewedAt ?? (vessel.kind === "fermenter" ? fill.filledAt : null);
  return (
    <div className="rounded-lg border-l-4 bg-muted/30 p-3" style={{ borderLeftColor: color }}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-lg font-semibold" style={{ color }}>{fill.flavorName}</span>
        <span className="text-sm">
          {amountWord(fill)}
          {amountInWord(fill) !== amountWord(fill) && <span className="text-muted-foreground"> of {amountInWord(fill)} in</span>}
        </span>
      </div>
      <div className="mt-1 text-sm text-muted-foreground">
        {vessel.kind === "fermenter"
          ? `Brewed ${dateWord(fill.filledAt)}, ${agoWord(daysSince(fill.filledAt))}`
          : `In since ${dateWord(fill.filledAt)}, ${dayWord(daysSince(fill.filledAt))}${brewed ? `; brewed ${dateWord(brewed)}, ${agoWord(daysSince(brewed))}` : ""}`}
        {fill.fromVesselName && fill.fromVesselName !== vessel.name && ` · from ${fill.fromVesselName}`}
      </div>
      {/* More of the flavor that went in with what the brite already held (owner, 2026-12-23): how much, when, from where. */}
      {fill.added.map((a) => (
        <div key={a.id} className="text-sm text-muted-foreground" data-testid="text-fill-added">
          {gal(a.gallons)} more added {dateWord(a.at)}{a.fromVesselName ? ` from ${a.fromVesselName}` : ""}{a.brewedAt ? `, brewed ${dateWord(a.brewedAt)}` : ""}
        </div>
      ))}
      {fill.volumeGal !== null && vessel.kind !== "fermenter" && <div className="text-sm text-muted-foreground">{packagesWord(fill.volumeGal)}</div>}
      {fill.notes && <p className="mt-1 whitespace-pre-line text-sm">{fill.notes}</p>}
    </div>
  );
}

export function VesselDialog({ vessel, data, onClose }: { vessel: TankMapVessel | null; data: TankMapData; onClose: () => void }) {
  const { toast } = useToast();
  const { user } = useAuth();
  // What a vessel holds is the staff's to record as well as an admin's (owner, 2026-12-14:
  // "let's let staff modify what is in the tanks and fridge on tank map"; from 2026-12-10
  // until then a staff login only looked). A vessel's settings and a batch's readings stay
  // an admin's.
  const isElevated = user?.role === "admin" || user?.role === "super_admin";
  const [mode, setMode] = useState<Mode>("view");
  const [target, setTarget] = useState<TankMapFill | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [confirmStarter, setConfirmStarter] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const [reading, setReading] = useState(false);
  useEffect(() => {
    setMode("view");
    setTarget(null);
    setConfirmRemove(null);
    setConfirmStarter(null);
    setSettings(false);
    setReading(false);
  }, [vessel?.id]);

  const act = useMutation({
    mutationFn: async (a: Action) => {
      await apiRequest(a.method, a.url, a.body);
      return a;
    },
    // The map is the confirmation: once something is recorded the dialog gets out of the way.
    onSuccess: (a) => {
      queryClient.invalidateQueries({ queryKey: TANK_MAP_KEY });
      queryClient.invalidateQueries({ queryKey: [FLOOR_TASKS_URL] });
      if (a.stock) {
        // Sale stock moved: the inventory's screens show it right away.
        queryClient.invalidateQueries({ queryKey: ["/api/productions"] });
        queryClient.invalidateQueries({ queryKey: ["/api/products"] });
        refreshStockViews();
      }
      toast({ title: a.done });
      onClose();
    },
    onError: (e) => toast({ title: "That didn't save", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });

  if (!vessel) return null;
  const isFridge = vessel.kind === "fridge";
  const tankFill = isFridge ? null : vessel.fills[0] ?? null;
  const pending = act.isPending;
  const start = (m: Mode, f: TankMapFill | null) => { setMode(m); setTarget(f); setConfirmRemove(null); setConfirmStarter(null); };
  // What went into this vessel last time is the best guess for the next batch. A part split
  // off a fill is recorded against the same vessel and is not a batch, and a figure above
  // the vessel's size (its size was corrected since) is not offered. Where more was added
  // to a brite, the fill holding both lots is the batch, not either half of that event.
  const batches = data.recent.filter((f) => f.vesselId === vessel.id && f.volumeGalIn !== null && !(f.fromFillId && f.fromVesselName === f.vesselName)
    && f.outcome !== "added" && f.outcome !== "carried");
  const lastBatch = batches.sort((a, b) => b.filledAt.localeCompare(a.filledAt))[0]?.volumeGalIn ?? null;
  const lastGal = lastBatch !== null && (!vessel.capacityGal || lastBatch <= vessel.capacityGal) ? lastBatch : null;

  const fillActions = (f: TankMapFill) => (
    <div className="flex flex-wrap gap-2">
      {!isFridge && (
        <Button onClick={() => start("move", f)} data-testid="button-move"><ArrowRightLeft className="mr-1.5 h-4 w-4" />Move to…</Button>
      )}
      {isFridge && (
        <Button onClick={() => start("sale", f)} data-testid="button-to-sale"><Tag className="mr-1.5 h-4 w-4" />To sale stock</Button>
      )}
      <Button variant="secondary" onClick={() => start("empty", f)} data-testid="button-empty">
        <PackageOpen className="mr-1.5 h-4 w-4" />{isFridge ? "Kegs out" : "Packaged or dumped"}
      </Button>
      <Button variant="outline" onClick={() => start("edit", f)} data-testid="button-edit"><Pencil className="mr-1.5 h-4 w-4" />Edit</Button>
      {/* What is left of a batch can become the fermenter's starter: the batch ends and the tank says so. */}
      {vessel.kind === "fermenter" && (confirmStarter === f.id ? (
        <Button variant="secondary" disabled={pending} data-testid="button-starter-confirm"
          onClick={() => act.mutate({ method: "POST", url: `/api/tank-map/fills/${f.id}/empty`, body: { outcome: "starter" }, done: `${vessel.name} holds ${f.flavorName} starter` })}>
          Yes, what's left is starter
        </Button>
      ) : (
        <Button variant="outline" onClick={() => { setConfirmStarter(f.id); setConfirmRemove(null); }} data-testid="button-starter">
          <Droplets className="mr-1.5 h-4 w-4" />Keep as starter
        </Button>
      ))}
      {confirmRemove === f.id ? (
        // On a brite that has had more added, the last thing entered is that addition: it is
        // what comes back out, and the brite holds again what it held before.
        <Button variant="destructive" disabled={pending} data-testid="button-remove-confirm"
          onClick={() => act.mutate({ method: "DELETE", url: `/api/tank-map/fills/${f.id}`, done: lastAdded(f) ? `${gal(lastAdded(f)!.gallons)} taken back out of ${vessel.name}` : "Removed" })}>
          {lastAdded(f)
            ? `Yes, the ${gal(lastAdded(f)!.gallons)}${lastAdded(f)!.fromVesselName ? ` from ${lastAdded(f)!.fromVesselName}` : ""} never went in`
            : "Yes, it was never there"}
        </Button>
      ) : (
        <Button variant="ghost" className="text-muted-foreground" onClick={() => { setConfirmRemove(f.id); setConfirmStarter(null); }} data-testid="button-remove">
          <Trash2 className="mr-1.5 h-4 w-4" />Entered by mistake
        </Button>
      )}
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl" data-testid="vessel-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between gap-2">
            <span>{vessel.name}</span>
            {isElevated && (
              <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground" title={cleaningShown(vessel) ? "Name, size and last cleaning" : "Rename or resize"} aria-label={cleaningShown(vessel) ? "Name, size and last cleaning" : "Rename or resize"} onClick={() => setSettings((s) => !s)} data-testid="button-vessel-settings">
                <Settings2 className="h-4 w-4" />
              </Button>
            )}
          </DialogTitle>
          <DialogDescription>
            {isSmallPot(vessel) ? "Small pot" : `${VESSEL_KIND_LABELS[vessel.kind]}${vessel.shape ? `, ${SHAPE_WORDS[vessel.shape]}` : ""}`}{vessel.capacityGal ? `, ${gal(vessel.capacityGal)}` : ""}{vessel.notes ? ` · ${vessel.notes}` : ""}
          </DialogDescription>
        </DialogHeader>

        {cleaningShown(vessel) && (
          <p className={`text-sm ${cleaningShown(vessel)!.batches >= data.cleanEvery ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`} data-testid="text-since-cleaning">
            {cleaningSentence(cleaningShown(vessel)!, data.cleanEvery)}
          </p>
        )}

        {settings && (
          <VesselSettings vessel={vessel} pending={pending} onCancel={() => setSettings(false)}
            onSubmit={(body) => act.mutate({ method: "PATCH", url: `/api/tank-map/vessels/${vessel.id}`, body, done: "Vessel saved" })} />
        )}

        {/* A tank: one thing at a time. Empty, it says what it is good for, and can be filled. */}
        {!isFridge && !tankFill && mode !== "fill" && (
          <div className="space-y-4">
            <StatusControl key={`${vessel.id}-${vessel.status ?? "none"}-${vessel.starterFlavorId ?? ""}`} vessel={vessel} flavors={data.flavors} pending={pending}
              onSet={(body, done) => act.mutate({ method: "PATCH", url: `/api/tank-map/vessels/${vessel.id}/status`, body, done })} />
            <div className="space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">New batch</div>
              {vessel.status === "needs_cleaning" && (
                <p className="text-sm text-amber-700 dark:text-amber-400" data-testid="text-needs-cleaning">{vessel.name} is marked as needing cleaning.</p>
              )}
              <p className="text-xs text-muted-foreground">Filling it here puts the batch on the map only. Checking off a Brew on the checklist also draws the ingredients.</p>
              <FillForm vessel={vessel} flavors={data.flavors} initial={null} lastGal={lastGal} pending={pending}
                onSubmit={(body) => act.mutate({ method: "POST", url: `/api/tank-map/vessels/${vessel.id}/fills`, body, done: `${vessel.name} filled` })} />
            </div>
          </div>
        )}
        {!isFridge && tankFill && mode === "view" && (
          <div className="space-y-3">
            <FillDetails fill={tankFill} vessel={vessel} />
            {fillActions(tankFill)}
            <div className="space-y-2 rounded-lg border p-3" data-testid="batch-readings">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Readings</div>
                {isElevated && !reading && (
                  <Button variant="outline" onClick={() => setReading(true)} data-testid="button-add-reading"><FlaskConical className="mr-1.5 h-4 w-4" />Add reading</Button>
                )}
              </div>
              {reading && <ReadingForm fill={tankFill} onSaved={() => setReading(false)} />}
              <ReadingsList fill={tankFill} limit={reading ? 3 : 6} />
            </div>
          </div>
        )}

        {/* The fridge: a shelf of keg groups, and room for more. */}
        {isFridge && mode === "view" && (
          <div className="space-y-3">
            {vessel.fills.length === 0 && <p className="text-sm text-muted-foreground">No kegs in the fridge.</p>}
            {vessel.fills.map((f) => (
              <div key={f.id} className="space-y-2">
                <FillDetails fill={f} vessel={vessel} />
                {fillActions(f)}
              </div>
            ))}
            <Button variant="outline" className={TOUCH} onClick={() => start("fill", null)} data-testid="button-add-kegs"><Plus className="mr-1.5 h-4 w-4" />Add kegs</Button>
          </div>
        )}
        {isFridge && mode === "fill" && (
          <FillForm vessel={vessel} flavors={data.flavors} initial={null} pending={pending} onCancel={() => setMode("view")}
            onSubmit={(body) => act.mutate({ method: "POST", url: `/api/tank-map/vessels/${vessel.id}/fills`, body, done: "Kegs added" })} />
        )}

        {mode === "edit" && target && (
          <FillForm vessel={vessel} flavors={data.flavors} initial={target} pending={pending} onCancel={() => setMode("view")}
            onSubmit={(body) => act.mutate({ method: "PATCH", url: `/api/tank-map/fills/${target.id}`, body, done: "Saved" })} />
        )}
        {mode === "move" && target && (
          <MoveForm fill={target} vessel={vessel} vessels={data.vessels} pending={pending} onCancel={() => setMode("view")}
            onSubmit={(body) => act.mutate({ method: "POST", url: `/api/tank-map/fills/${target.id}/move`, body, done: "Moved" })} />
        )}
        {mode === "empty" && target && (
          <EmptyForm fill={target} vessel={vessel} pending={pending} onCancel={() => setMode("view")}
            onSubmit={(body) => act.mutate({ method: "POST", url: `/api/tank-map/fills/${target.id}/empty`, body, done: FILL_OUTCOME_LABELS[body.outcome as FillOutcome] })} />
        )}
        {mode === "sale" && target && (
          <ToSaleForm fill={target} vessel={vessel} pending={pending} onCancel={() => setMode("view")}
            onSubmit={(body, sixtels) => act.mutate({ method: "POST", url: `/api/tank-map/fills/${target.id}/to-sale`, body, done: `${kegCountWord(sixtels, "sixth")} to sale stock`, stock: true })} />
        )}
      </DialogContent>
    </Dialog>
  );
}
