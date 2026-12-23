/**
 * What the Brewing and Production tabs share (pages/tank-map.tsx): how dates, gallons,
 * kegs and statuses are said, the flavors' colors, and the small controls every form on
 * the floor uses.
 */
import { formatInTimeZone } from "date-fns-tz";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { FLAVOR_ACCENTS } from "@/lib/flavor-display";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import {
  REMAINDER_GALLONS,
  VESSEL_STATUS_LABELS,
  kegCountWord,
  packagesFromGallons,
  type Leaves,
  type TankMapData,
  type TankMapFill,
  type TankMapVessel,
} from "@shared/tank-map";

export const TZ = PICKUP_POLICY.timezone;
export const TANK_MAP_KEY = ["/api/tank-map"];
export const FLOOR_TASKS_URL = "/api/floor/tasks";

/** Inputs and buttons a finger can hit on the wall tablet. */
export const TOUCH = "h-11 text-base";

export const dateWord = (iso: string) => formatInTimeZone(new Date(iso), TZ, "MMM d");
export const timeWord = (iso: string) => formatInTimeZone(new Date(iso), TZ, "h:mm a");
/** Calendar days in the brewery's time zone: something that went in yesterday afternoon has been in a day. */
const dayNumber = (d: Date) => {
  const [y, m, day] = formatInTimeZone(d, TZ, "yyyy-MM-dd").split("-").map(Number);
  return Date.UTC(y, m - 1, day) / 86_400_000;
};
export const daysSince = (iso: string) => Math.max(0, dayNumber(new Date()) - dayNumber(new Date(iso)));
export const dayWord = (n: number) => (n === 0 ? "today" : `${n} ${n === 1 ? "day" : "days"}`);
/** How long ago, in days: "today", "6 days ago". */
export const agoWord = (n: number) => (n === 0 ? "today" : `${dayWord(n)} ago`);
export const gal = (n: number) => `${Number.isInteger(n) ? n : Number(n.toFixed(1))} gal`;
export const round = (n: number) => Math.round(n);
export const todayInput = () => formatInTimeZone(new Date(), TZ, "yyyy-MM-dd");
export const inputDate = (iso: string | null) => (iso ? formatInTimeZone(new Date(iso), TZ, "yyyy-MM-dd") : "");
/** A date typed on the tablet, as midday that day: the staff's calendar day, whatever the clock says. */
export const fromInput = (d: string) => (d ? new Date(`${d}T12:00:00`).toISOString() : undefined);
/** A calendar day (YYYY-MM-DD) in words: "Monday, Nov 23". */
export const calendarDayWord = (day: string, pattern = "EEEE, MMM d") => formatInTimeZone(new Date(`${day}T12:00:00Z`), "UTC", pattern);

const FALLBACK_ACCENTS = Object.values(FLAVOR_ACCENTS);
/** The flavor's accent from Our Kombucha; a flavor without one gets a steady pick from the same set. */
export function accentFor(name: string): string {
  if (FLAVOR_ACCENTS[name]) return FLAVOR_ACCENTS[name];
  const hash = Array.from(name).reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  return FALLBACK_ACCENTS[hash % FALLBACK_ACCENTS.length];
}

/** The amount in a fill, in words: gallons in a tank, kegs of their size in the fridge. */
export const amountWord = (f: TankMapFill) => (f.kegs !== null ? kegCountWord(f.kegs, f.kegSize) : f.volumeGal !== null ? gal(f.volumeGal) : "");
/** The amount as it went in, before any part moved on or left. */
export const amountInWord = (f: TankMapFill) => (f.kegsIn !== null ? kegCountWord(f.kegsIn, f.kegSize) : f.volumeGalIn !== null ? gal(f.volumeGalIn) : amountWord(f));
/** What a tank's contents would package into. */
export function packagesWord(gallons: number) {
  const p = packagesFromGallons(gallons);
  return `≈ ${round(p.cases)} cases or ${round(p.sixtels)} sixtels`;
}

/**
 * Whether a brite can take a flavor: when it is empty, or already holds that flavor, which
 * more of it goes in with (owner, 2026-12-23: "We should be able to add the same flavor to
 * a brite that contains kombucha already"). One holding another flavor can't.
 */
export const briteTakes = (v: TankMapVessel, flavorId: string | null | undefined) =>
  v.kind === "brite" && (v.fills.length === 0 || (!!flavorId && v.fills[0].flavorId === flavorId));
/**
 * A tank that already holds the flavor, in a list of places a batch can go: "has 100 of
 * 310 gal". Kept short: the choice sits in half a row of the check-off, and the line under
 * it says the rest.
 */
export const heldWord = (v: TankMapVessel) => {
  const held = v.fills[0]?.volumeGal ?? 0;
  return v.capacityGal ? `has ${Number(held.toFixed(1))} of ${gal(v.capacityGal)}` : `has ${gal(held)}`;
};

/** An empty tank's status in words: "Clean", "Needs cleaning", "Mist starter"; null when nobody has said. */
export const statusWord = (v: TankMapVessel) =>
  v.status === "starter" ? `${v.starterFlavorName ?? "Unknown"} starter` : v.status ? VESSEL_STATUS_LABELS[v.status] : null;
/** How long it has been that way. */
export const sinceWord = (iso: string) => `since ${dateWord(iso)} · ${dayWord(daysSince(iso))}`;

/** What a tank can be left as when a batch moves on or comes out, given what would stay in it. */
export function leavesOptions(vessel: TankMapVessel, flavorName: string, remaining: number): { value: Leaves; label: string }[] {
  return [
    ...(remaining > REMAINDER_GALLONS ? [{ value: "batch" as const, label: `Still ${gal(remaining)} of ${flavorName}` }] : []),
    // Starter lives in the fermenters.
    ...(vessel.kind === "fermenter" ? [{ value: "starter" as const, label: `${flavorName} starter` }] : []),
    { value: "needs_cleaning" as const, label: VESSEL_STATUS_LABELS.needs_cleaning },
    { value: "clean" as const, label: VESSEL_STATUS_LABELS.clean },
  ];
}
/**
 * What is preselected: what remains stays the batch; an emptied brite needs cleaning; an
 * emptied fermenter may or may not hold starter, so that one is asked.
 */
export function leavesChoice(picked: Leaves | null, options: { value: Leaves }[], vessel: TankMapVessel): Leaves | null {
  if (picked && options.some((o) => o.value === picked)) return picked;
  if (options.some((o) => o.value === "batch")) return "batch";
  return vessel.kind === "fermenter" ? null : "needs_cleaning";
}

export function FlavorDot({ name }: { name: string }) {
  return <span className="mr-1.5 inline-block h-2.5 w-2.5 rounded-full align-middle" style={{ background: accentFor(name) }} aria-hidden="true" />;
}

export function FlavorSelect({ value, onChange, flavors, testId = "select-flavor", className }: {
  value: string;
  onChange: (id: string) => void;
  flavors: TankMapData["flavors"];
  testId?: string;
  className?: string;
}) {
  const active = flavors.filter((f) => f.isActive || f.id === value);
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className={className} data-testid={testId}><SelectValue placeholder="Flavor" /></SelectTrigger>
      <SelectContent>
        {active.map((f) => (
          <SelectItem key={f.id} value={f.id}>
            <span className="inline-flex items-center"><FlavorDot name={f.name} />{f.name}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** "After this, FV2 is": what the tank is left as when a batch moves on or comes out. */
export function LeavesPicker({ vessel, options, value, onPick }: {
  vessel: TankMapVessel;
  options: { value: Leaves; label: string }[];
  value: Leaves | null;
  onPick: (v: Leaves) => void;
}) {
  return (
    <div className="space-y-1" data-testid="leaves-picker">
      <Label>After this, {vessel.name} is</Label>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => (
          <Button key={o.value} type="button" variant={value === o.value ? "default" : "outline"} onClick={() => onPick(o.value)} data-testid={`leaves-${o.value}`}>
            {o.label}
          </Button>
        ))}
      </div>
      {value === null && <p className="text-xs text-muted-foreground">Pick one, so the map knows whether {vessel.name} can be brewed into.</p>}
    </div>
  );
}
