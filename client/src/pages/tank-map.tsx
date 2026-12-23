/**
 * The brewery floor on the wall tablet (owner, 2026-11-22): "changing the tank map page
 * into a tablet friendly page with 2 tabs: Brewing and Production. Brewing holds the
 * fermenters, logs readings, and has a weekly checklist for brewing and draining that I
 * populate. Production holds the brites and fridge and a weekly checklist for canning and
 * kegging from them."
 *
 * Every vessel is drawn where it stands (owner, 2026-11-16: the fermenters in a square,
 * the brites in an L, the fridge to the right), filled to its level in its flavor's color
 * (the accents the big names wear on Our Kombucha, FLAVOR_ACCENTS). Tapping one records a
 * fill, a move, what was packaged, a reading, or what an empty tank is good for. Each tab
 * carries its week's checklist, and checking a task off records the tank event and logs
 * the production in the inventory together (server/floor-tasks.ts). Under them the week
 * ahead reads the open tasks against the tanks, so a drain with no brite to go to shows
 * before the day comes.
 *
 * Staff and admins. The pieces are in components/floor/, the server side in
 * server/tank-map.ts and server/floor-tasks.ts, the shapes in shared/.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/hooks/use-auth";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { WeekChecklist } from "@/components/floor/checklist";
import { ReadingsCard } from "@/components/floor/readings";
import { FLOOR_TASKS_URL, FlavorDot, TANK_MAP_KEY, amountInWord, amountWord, calendarDayWord, dateWord, timeWord } from "@/components/floor/shared";
import { FridgeCard, TankCard, VesselDialog, Zone, lPosition } from "@/components/floor/tanks";
import { WeekAhead } from "@/components/floor/week-ahead";
import { TASK_AREA_LABELS, planWeek, type FloorTasksData, type TaskArea } from "@shared/floor-tasks";
import { isSmallPot, type FillOutcome, type JoinOutcome, type TankMapData, type TankMapFill, type VesselKind } from "@shared/tank-map";

type Width = "narrow" | "four" | "wide";

/**
 * How much room the page has: the tanks beside the list want about 900px, four tiles in
 * a row about 740. Measured on the page itself, because the sidebar beside it may be open
 * or closed. `roomy` says whether three small tiles fit across a single column (a phone's
 * width doesn't take them).
 */
function usePageWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<Width>("four");
  const [roomy, setRoomy] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const w = el.offsetWidth;
      setWidth(w >= 900 ? "wide" : w >= 740 ? "four" : "narrow");
      setRoomy(w >= 520);
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width, roomy] as const;
}

const tabFromUrl = (): TaskArea => (new URLSearchParams(window.location.search).get("tab") === "production" ? "production" : "brewing");

type ActivityEvent = { at: string; text: string; flavor: string; key: string };

/** The last few things that happened, read off the fills. */
function RecentActivity({ recent }: { recent: TankMapFill[] }) {
  const events = useMemo(() => {
    const out: ActivityEvent[] = [];
    for (const f of recent) {
      const amount = amountWord(f);
      const what = `${amount ? `${amount} of ` : ""}${f.flavorName}`;
      const amountIn = amountInWord(f);
      const whatWentIn = `${amountIn ? `${amountIn} of ` : ""}${f.flavorName}`;
      // More of a flavor added to the brite that held it (owner, 2026-12-23) is three rows:
      // the gallons that arrived ("added"), the fill that was there ("carried"), and the one
      // holding both, which carries on with the first one's dates. The list says it once, on
      // the gallons that arrived: the other two are no event of their own.
      if (f.fromFillId) {
        if (!f.added.length && f.fromVesselName && f.fromVesselName !== f.vesselName) {
          out.push({ at: f.filledAt, text: `${whatWentIn} moved from ${f.fromVesselName} to ${f.vesselName}${f.outcome === "added" ? ", in with what it held" : ""}`, flavor: f.flavorName, key: `${f.id}-in` });
        }
      } else {
        out.push({ at: f.filledAt, text: `${f.vesselName} filled with ${whatWentIn}`, flavor: f.flavorName, key: `${f.id}-in` });
      }
      if (f.emptiedAt && f.outcome && f.outcome !== "moved" && f.outcome !== "added" && f.outcome !== "carried") {
        const verb: Record<Exclude<FillOutcome, "moved" | "delivered" | "starter" | "sale" | "used_as_starter" | JoinOutcome>, string> = { packaged: "packaged", dumped: "dumped", other: "emptied" };
        const text = f.outcome === "delivered" ? `${what} out of ${f.vesselName}`
          : f.outcome === "starter" ? `${what} kept as starter in ${f.vesselName}`
          : f.outcome === "sale" ? `${what} from ${f.vesselName} to sale stock`
          : f.outcome === "used_as_starter" ? `${what} from ${f.vesselName} used as starter`
          : `${what} ${verb[f.outcome]} from ${f.vesselName}`;
        out.push({ at: f.emptiedAt, text, flavor: f.flavorName, key: `${f.id}-out` });
      }
    }
    return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 15);
  }, [recent]);
  if (!events.length) return null;
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Recent</div>
        <ul className="mt-1 divide-y text-sm" data-testid="recent-activity">
          {events.map((e) => (
            <li key={e.key} className="flex items-baseline gap-3 py-1.5">
              <span className="w-14 shrink-0 text-muted-foreground">{dateWord(e.at)}</span>
              <span><FlavorDot name={e.flavor} />{e.text}</span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

/** The calendar day after one, YYYY-MM-DD. */
const dayAfter = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
};

export default function TankMapPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  const [tab, setTab] = useState<TaskArea>(tabFromUrl);
  const [weekOffset, setWeekOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pageRef, width, roomy] = usePageWidth();

  const map = useQuery<TankMapData>({ queryKey: TANK_MAP_KEY, refetchInterval: 60_000 });
  // Left open on the wall, the page pulls the lists on its own, like the orders board.
  const lists = useQuery<FloorTasksData>({
    queryKey: [FLOOR_TASKS_URL, weekOffset],
    queryFn: () => apiRequest("GET", `${FLOOR_TASKS_URL}?weekOffset=${weekOffset}`),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });

  // The week after the one shown, for the second card under each checklist (owner,
  // 2026-12-02: "Add a Next Week card below this", "On both tabs please"). Its tasks come
  // with whatever is still open from before it, so its plan starts where this week ends.
  const followingLists = useQuery<FloorTasksData>({
    queryKey: [FLOOR_TASKS_URL, weekOffset + 1],
    queryFn: () => apiRequest("GET", `${FLOOR_TASKS_URL}?weekOffset=${weekOffset + 1}`),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });

  const data = map.data;
  const week = lists.data;
  const following = followingLists.data;
  const vessels = data?.vessels ?? [];
  const byKind = (kind: VesselKind) => vessels.filter((v) => v.kind === kind);
  // The small pots stand in their own row under the fermenters (owner, 2026-12-10: "3 45
  // gallon pots used mostly for brewing Hummingbrew for 1/6 barrels and used as starter for
  // other flavors"). They are fermenters in every other way.
  const allFermenters = byKind("fermenter");
  const fermenters = allFermenters.filter((v) => !isSmallPot(v));
  const pots = allFermenters.filter((v) => isSmallPot(v));
  const potIds = new Set(pots.map((v) => v.id));
  const brites = byKind("brite");
  const fridges = byKind("fridge");
  const selected = vessels.find((v) => v.id === selectedId) ?? null;
  const plan = useMemo(() => (data && week ? planWeek(data.vessels, week.tasks, week.days, week.today) : null), [data, week]);
  // The week after, once it is the one that follows the week shown: while a new week loads,
  // the last answer is still held.
  const nextWeek = week && following && following.mondayISO === dayAfter(week.days[6]) ? following : null;
  // Both weeks read as one plan, the week shown and then the week after (owner, 2026-12-18,
  // of the tanks' lanes: "Can you show 14 days on here?"). The week after's list comes with
  // everything still open from before it, so its tasks are all the plan needs, and its
  // warnings are the ones the second checklist shows.
  const twoWeekPlan = useMemo(
    () => (data && week && nextWeek ? planWeek(data.vessels, nextWeek.tasks, [...week.days, ...nextWeek.days], week.today) : null),
    [data, week, nextWeek],
  );
  // What the lanes show: both weeks, or the week shown alone when the week after can't be
  // had. While the two lists are not yet a pair and one of them is still on its way, the
  // lanes keep what they showed: nothing on a first load, the two weeks before when the
  // week is changed. So they never show seven days and then jump to fourteen.
  const onItsWay = !nextWeek && (lists.isFetching || followingLists.isFetching);
  const settledAhead = !week ? null
    : nextWeek && twoWeekPlan ? { plan: twoWeekPlan, days: [...week.days, ...nextWeek.days], today: week.today, tasks: nextWeek.tasks }
    : plan ? { plan, days: week.days, today: week.today, tasks: week.tasks } : null;
  const shownAhead = useRef<typeof settledAhead>(null);
  if (!onItsWay) shownAhead.current = settledAhead;
  const ahead = shownAhead.current;
  const aheadTitle = (of: string) => `${ahead && ahead.days.length > 7 ? "Two weeks" : "The week"} ahead in the ${of}`;

  const pickTab = (t: TaskArea) => {
    setTab(t);
    // The tab is in the address, so the tablet can be left on one and a link can point at either.
    const url = new URL(window.location.href);
    if (t === "brewing") url.searchParams.delete("tab");
    else url.searchParams.set("tab", t);
    window.history.replaceState(window.history.state, "", url.pathname + url.search);
  };

  const datesOf = (w: FloorTasksData) => `${calendarDayWord(w.days[0], "MMM d")} – ${calendarDayWord(w.days[6], "MMM d")}`;
  const nameOfWeek = (offset: number) => (offset === 0 ? "This week" : offset === 1 ? "Next week" : offset === -1 ? "Last week" : "Week of");
  const weekLabel = week ? datesOf(week) : "";
  const weekName = nameOfWeek(weekOffset);
  const openCount = (area: TaskArea) => (week ? week.tasks.filter((t) => t.area === area && !t.doneAt).length : 0);
  const updatedAt = Math.max(map.dataUpdatedAt, lists.dataUpdatedAt);
  const wide = width === "wide";
  const four = width === "four";
  // Wide: the tanks on the left with their readings under them, the list on the right.
  // Otherwise one column, the list straight after the tanks.
  const columns = wide ? "grid grid-cols-2 grid-rows-[auto_1fr] items-start gap-6" : "space-y-6";

  const checklist = (area: TaskArea) =>
    week && data ? (
      <div className="space-y-6">
        <WeekChecklist area={area} data={week} map={data} plan={plan} isAdmin={isAdmin} />
        {/* Only once it is the week after the one above: while a new week loads, the last answer is still held. */}
        {nextWeek && (
          <WeekChecklist area={area} data={nextWeek} map={data} plan={twoWeekPlan} isAdmin={isAdmin}
            following={{ name: nameOfWeek(weekOffset + 1), dates: datesOf(nextWeek) }} />
        )}
      </div>
    ) : (
      <Card>
        <CardContent className="p-4 text-sm text-muted-foreground">
          {lists.error ? `Couldn't load the checklist: ${apiErrorMessage(lists.error, "the server didn't answer")}` : <Loader2 className="h-5 w-5 animate-spin" />}
        </CardContent>
      </Card>
    );

  return (
    <StaffLayout>
      <div ref={pageRef} className="space-y-5 p-4 md:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold" data-testid="text-page-title">Tank Map</h1>
            <p className="text-lg text-muted-foreground" data-testid="text-week">
              {weekName}{weekLabel ? `${weekName === "Week of" ? " " : " · "}${weekLabel}` : ""}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="mr-1 hidden text-xs text-muted-foreground sm:inline" data-testid="text-updated">
              {updatedAt ? `Updated ${timeWord(new Date(updatedAt).toISOString())}` : ""}
            </span>
            <Button variant="outline" size="icon" className="h-11 w-11" onClick={() => setWeekOffset((w) => w - 1)} aria-label="Previous week" data-testid="button-prev-week">
              <ChevronLeft className="h-6 w-6" />
            </Button>
            <Button variant={weekOffset === 0 ? "secondary" : "outline"} className="h-11 px-4 text-base" onClick={() => setWeekOffset(0)} data-testid="button-this-week">
              Today
            </Button>
            <Button variant="outline" size="icon" className="h-11 w-11" onClick={() => setWeekOffset((w) => w + 1)} aria-label="Next week" data-testid="button-next-week">
              <ChevronRight className="h-6 w-6" />
            </Button>
            <Button variant="ghost" size="icon" className="h-11 w-11" onClick={() => { map.refetch(); lists.refetch(); followingLists.refetch(); }} aria-label="Refresh" data-testid="button-refresh">
              <RefreshCw className={`h-5 w-5 ${map.isFetching || lists.isFetching || followingLists.isFetching ? "animate-spin" : ""}`} />
            </Button>
          </div>
        </div>

        {map.isLoading && <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>}
        {map.error && <p className="text-sm text-destructive">Couldn't load the tank map: {apiErrorMessage(map.error, "the server didn't answer")}</p>}

        {data && (
          <Tabs value={tab} onValueChange={(v) => pickTab(v as TaskArea)}>
            <TabsList className="grid h-14 w-full grid-cols-2 p-1 sm:w-[28rem]">
              {(["brewing", "production"] as const).map((area) => (
                <TabsTrigger key={area} value={area} className="h-12 text-lg" data-testid={`tab-${area}`}>
                  {TASK_AREA_LABELS[area]}
                  {openCount(area) > 0 && (
                    <span className="ml-2 rounded-full bg-foreground/10 px-2 py-0.5 text-xs font-semibold tabular-nums" title="Tasks still open on this list">{openCount(area)}</span>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>

            <TabsContent value="brewing" className="mt-4 space-y-6">
              <div className={columns}>
                <div className={`space-y-5 ${wide ? "col-start-1 row-start-1" : ""}`}>
                  <Zone title="Fermenters">
                    {/* Beside the list, or on a phone, the fermenters stand in their square; in between, in a row. */}
                    <div className={`grid gap-4 ${four ? "grid-cols-4" : "grid-cols-2"}`} data-testid="tank-map">
                      {fermenters.map((v) => <TankCard key={v.id} vessel={v} cleanEvery={data.cleanEvery} onOpen={() => setSelectedId(v.id)} />)}
                      {!allFermenters.length && <p className="col-span-2 text-sm text-muted-foreground">No fermenters set up.</p>}
                    </div>
                  </Zone>
                  {pots.length > 0 && (
                    <Zone title="Small pots">
                      {/* Three to a row where they fit; in a row of four they keep the fermenters' columns. */}
                      <div className={`grid gap-4 ${four ? "grid-cols-4" : wide || roomy ? "grid-cols-3" : "grid-cols-2"}`} data-testid="small-pots">
                        {pots.map((v) => <TankCard key={v.id} vessel={v} small onOpen={() => setSelectedId(v.id)} />)}
                      </div>
                    </Zone>
                  )}
                </div>
                <div className={wide ? "col-start-2 row-span-2 row-start-1" : ""}>{checklist("brewing")}</div>
                <div className={wide ? "col-start-1 row-start-2" : ""}><ReadingsCard vessels={allFermenters} /></div>
              </div>
              {ahead && (
                <WeekAhead
                  title={aheadTitle("tanks")}
                  groups={[
                    { label: "Fermenters", lanes: ahead.plan.lanes.filter((l) => l.kind === "fermenter" && !potIds.has(l.vesselId)) },
                    { label: "Small pots", lanes: ahead.plan.lanes.filter((l) => potIds.has(l.vesselId)) },
                    { label: "Brites", lanes: ahead.plan.lanes.filter((l) => l.kind === "brite") },
                  ]}
                  days={ahead.days}
                  today={ahead.today}
                  tasks={ahead.tasks}
                  plan={ahead.plan}
                />
              )}
            </TabsContent>

            <TabsContent value="production" className="mt-4 space-y-6">
              <div className={columns}>
                {four ? (
                  // In a row: the brites, then the fridge.
                  <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,1fr)] gap-4" data-testid="tank-map">
                    <Zone title="Brite tanks" className="flex flex-col">
                      <div className="grid flex-1 grid-cols-3 gap-4">
                        {brites.map((v) => <TankCard key={v.id} vessel={v} onOpen={() => setSelectedId(v.id)} />)}
                      </div>
                    </Zone>
                    <Zone title="Keg fridge" className="flex flex-col">
                      <div className="flex flex-1 flex-col gap-4">
                        {fridges.map((v) => <FridgeCard key={v.id} vessel={v} onOpen={() => setSelectedId(v.id)} />)}
                      </div>
                    </Zone>
                  </div>
                ) : (
                  // The brites in their L, and the fridge in the corner the L leaves open.
                  <Zone title="Brite tanks and keg fridge" className={wide ? "col-start-1 row-start-1" : ""}>
                    <div className="grid grid-cols-2 gap-4" data-testid="tank-map">
                      {brites.map((v, i) => (
                        <div key={v.id} style={lPosition(i, brites.length)}>
                          <TankCard vessel={v} onOpen={() => setSelectedId(v.id)} />
                        </div>
                      ))}
                      {fridges.map((v, i) => (
                        <div key={v.id} style={i === 0 ? { gridColumn: 2, gridRow: 1 } : undefined}>
                          <FridgeCard vessel={v} onOpen={() => setSelectedId(v.id)} />
                        </div>
                      ))}
                      {!brites.length && !fridges.length && <p className="col-span-2 text-sm text-muted-foreground">No brite tanks or fridge set up.</p>}
                    </div>
                  </Zone>
                )}
                <div className={wide ? "col-start-2 row-span-2 row-start-1" : ""}>{checklist("production")}</div>
                <div className={wide ? "col-start-1 row-start-2" : ""}><ReadingsCard vessels={brites} /></div>
              </div>
              {ahead && (
                <WeekAhead
                  title={aheadTitle("brites")}
                  groups={[{ label: "Brites", lanes: ahead.plan.lanes.filter((l) => l.kind === "brite") }]}
                  days={ahead.days}
                  today={ahead.today}
                  tasks={ahead.tasks}
                  plan={ahead.plan}
                />
              )}
            </TabsContent>
          </Tabs>
        )}

        {data && <RecentActivity recent={data.recent} />}
      </div>

      {data && <VesselDialog vessel={selected} data={data} onClose={() => setSelectedId(null)} />}
    </StaffLayout>
  );
}
