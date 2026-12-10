/**
 * Readings on a batch (owner, 2026-11-22: "Brewing holds the fermenters, logs readings"):
 * pH, and total sugar in grams per litre, the unit the titration gives and the recipes
 * start from (40 g/L). A reading belongs to the batch and follows it from fermenter to
 * brite, so the one taken at packaging sits at the end of the same history.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { sugarPerServing, type TankMapFill, type TankMapVessel, type TankReading } from "@shared/tank-map";
import { FlavorDot, TANK_MAP_KEY, TOUCH, dateWord, dayWord, daysSince, fromInput, todayInput } from "./shared";

const one = (n: number) => Number(n.toFixed(1));
/** A reading in a few words: "pH 3.4 · 18 g/L". */
export const readingWord = (r: Pick<TankReading, "ph" | "sugarGl">) =>
  [r.ph !== null ? `pH ${r.ph}` : null, r.sugarGl !== null ? `${one(r.sugarGl)} g/L` : null].filter(Boolean).join(" · ");
export const latestReading = (f: TankMapFill): TankReading | null => f.readings[f.readings.length - 1] ?? null;
/** Sugar as a label would state it. */
export const servingWord = (gramsPerLitre: number) =>
  `≈ ${one(sugarPerServing(gramsPerLitre, 8))} g per 8 oz, ${one(sugarPerServing(gramsPerLitre, 12))} g per 12 oz can`;

/** Type a reading for a batch. */
export function ReadingForm({ fill, onSaved }: { fill: TankMapFill; onSaved?: () => void }) {
  const { toast } = useToast();
  const [ph, setPh] = useState("");
  const [sugar, setSugar] = useState("");
  const [date, setDate] = useState(todayInput());
  const [note, setNote] = useState("");
  const phN = ph === "" ? null : Number(ph);
  const sugarN = sugar === "" ? null : Number(sugar);
  const phOk = phN === null || (Number.isFinite(phN) && phN >= 0 && phN <= 14);
  const sugarOk = sugarN === null || (Number.isFinite(sugarN) && sugarN >= 0 && sugarN <= 500);
  const ok = (phN !== null || sugarN !== null) && phOk && sugarOk;
  const save = useMutation({
    mutationFn: () => apiRequest("POST", `/api/tank-map/fills/${fill.id}/readings`, {
      ph: phN ?? undefined,
      sugarGl: sugarN ?? undefined,
      // Today's reading is taken now; an earlier day's is filed at midday that day.
      takenAt: date === todayInput() ? undefined : fromInput(date),
      note: note.trim() || null,
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: TANK_MAP_KEY });
      toast({ title: "Reading saved" });
      setPh("");
      setSugar("");
      setNote("");
      onSaved?.();
    },
    onError: (e) => toast({ title: "That didn't save", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) save.mutate();
      }}
    >
      <div className="grid grid-cols-3 gap-3">
        <div className="space-y-1">
          <Label htmlFor="reading-ph">pH</Label>
          <Input id="reading-ph" className={TOUCH} type="number" inputMode="decimal" step="any" min="0" max="14" value={ph} onChange={(e) => setPh(e.target.value)} data-testid="input-reading-ph" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="reading-sugar">Sugar, g/L</Label>
          <Input id="reading-sugar" className={TOUCH} type="number" inputMode="decimal" step="any" min="0" value={sugar} onChange={(e) => setSugar(e.target.value)} data-testid="input-reading-sugar" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="reading-date">Taken</Label>
          <Input id="reading-date" className={TOUCH} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
      </div>
      <p className="text-xs text-muted-foreground" data-testid="text-reading-hint">
        {sugarN !== null && sugarOk ? `${servingWord(sugarN)}. ` : ""}Total sugar in grams per litre; a batch starts at 40.
        {!phOk && <span className="text-destructive"> pH runs from 0 to 14.</span>}
      </p>
      <div className="flex items-end gap-2">
        <div className="flex-1 space-y-1">
          <Label htmlFor="reading-note">Note</Label>
          <Input id="reading-note" className={TOUCH} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        </div>
        <Button type="submit" className={TOUCH} disabled={!ok || save.isPending} data-testid="button-save-reading">
          {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save reading
        </Button>
      </div>
    </form>
  );
}

/** A batch's readings, newest first, each with the tank it was taken in. */
export function ReadingsList({ fill, limit }: { fill: TankMapFill; limit?: number }) {
  const { toast } = useToast();
  const { user } = useAuth();
  // Readings are an admin's to take or remove; a staff login reads them (owner, 2026-12-10).
  const canEdit = user?.role === "admin" || user?.role === "super_admin";
  const [confirm, setConfirm] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/tank-map/readings/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: TANK_MAP_KEY });
      toast({ title: "Reading removed" });
    },
    onError: (e) => toast({ title: "That didn't work", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  const rows = fill.readings.slice().reverse().slice(0, limit ?? fill.readings.length);
  if (!rows.length) return <p className="text-sm text-muted-foreground">No readings yet.</p>;
  return (
    <ul className="divide-y text-sm" data-testid="readings-list">
      {rows.map((r) => (
        <li key={r.id} className="flex items-center gap-3 py-1.5">
          <span className="w-14 shrink-0 text-muted-foreground">{dateWord(r.takenAt)}</span>
          <span className="w-10 shrink-0 text-xs text-muted-foreground">{r.vesselName}</span>
          <span className="min-w-0 flex-1">
            <span className="font-medium tabular-nums">{readingWord(r) || "Note"}</span>
            {r.note && <span className="text-muted-foreground"> · {r.note}</span>}
          </span>
          {canEdit && (confirm === r.id ? (
            <Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate(r.id)} data-testid="button-reading-remove-confirm">Remove</Button>
          ) : (
            <Button size="icon" variant="ghost" className="h-8 w-8 text-muted-foreground" aria-label="Remove this reading" onClick={() => setConfirm(r.id)} data-testid="button-reading-remove">
              <X className="h-4 w-4" />
            </Button>
          ))}
        </li>
      ))}
    </ul>
  );
}

/**
 * The tab's readings at a glance: every tank with a batch in it, how old the batch is,
 * its latest reading, and for an admin a button to take another.
 */
export function ReadingsCard({ vessels }: { vessels: TankMapVessel[] }) {
  const { user } = useAuth();
  const canEdit = user?.role === "admin" || user?.role === "super_admin";
  const [openId, setOpenId] = useState<string | null>(null);
  const batches = vessels.filter((v) => v.kind !== "fridge" && v.fills.length > 0);
  const open = batches.find((v) => v.fills[0].id === openId);
  return (
    <Card data-testid="readings-card">
      <CardContent className="p-4">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Readings</div>
        {!batches.length && <p className="mt-2 text-sm text-muted-foreground">No batches to read.</p>}
        <ul className="mt-1 divide-y">
          {batches.map((v) => {
            const f = v.fills[0];
            const last = latestReading(f);
            const age = daysSince(f.brewedAt ?? f.filledAt);
            return (
              <li key={v.id} className="flex items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium"><FlavorDot name={f.flavorName} />{v.name} · {f.flavorName}</div>
                  <div className="text-xs text-muted-foreground" data-testid={`text-last-reading-${v.id}`}>
                    {age === 0 ? "Brewed today" : `Day ${age}`}
                    {last ? ` · ${readingWord(last)} · ${dateWord(last.takenAt)}${daysSince(last.takenAt) > 0 ? `, ${dayWord(daysSince(last.takenAt))} ago` : ""}` : " · no readings yet"}
                  </div>
                </div>
                {canEdit && (
                  <Button variant="outline" className={TOUCH} onClick={() => setOpenId(f.id)} data-testid={`button-add-reading-${v.id}`}>
                    <Plus className="mr-1.5 h-4 w-4" />Reading
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </CardContent>
      <Dialog open={!!open} onOpenChange={(o) => !o && setOpenId(null)}>
        {open && (
          <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="reading-dialog">
            <DialogHeader>
              <DialogTitle>{open.name} readings</DialogTitle>
              <DialogDescription>{open.fills[0].flavorName}, brewed {dateWord(open.fills[0].brewedAt ?? open.fills[0].filledAt)}</DialogDescription>
            </DialogHeader>
            <ReadingForm fill={open.fills[0]} onSaved={() => setOpenId(null)} />
            <ReadingsList fill={open.fills[0]} />
          </DialogContent>
        )}
      </Dialog>
    </Card>
  );
}
