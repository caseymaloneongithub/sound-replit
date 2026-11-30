import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { endOfWeek, format, startOfWeek, subDays, subWeeks } from "date-fns";
import type { AdminTask, AdminTaskCompletion } from "@shared/schema";
import { overdueInstances, overdueSince, type OverdueItem } from "@/lib/checklist-recurrence";
import { useAuth } from "@/hooks/use-auth";

/**
 * The checklist tasks that came due before this week and were never checked off: the
 * Weekly Checklist's "Incomplete Tasks from Prior Weeks" list and the sidebar's count are
 * this one list, read from the same two queries.
 *
 * It reads check-offs all the way back to when the oldest active task began, since a miss
 * stays on the list until it is checked off. Empty until both queries have answered, so
 * nothing flashes as overdue while the check-offs are still loading.
 *
 * The checklist is for admins and up (owner, 2026-11-30) and the server refuses anyone
 * else. The sidebar calls this for every portal login, so for staff it asks the server
 * nothing and the list is empty.
 */
export function useOverdueChecklist(): OverdueItem[] {
  const { user } = useAuth();
  const allowed = user?.role === "admin" || user?.role === "super_admin";
  const { data: tasks } = useQuery<AdminTask[]>({
    queryKey: ["/api/admin-tasks"],
    staleTime: 5 * 60_000,
    enabled: allowed,
  });
  const since = tasks ? overdueSince(tasks) : null;
  // A day of slack either side of the oldest date, so no time zone can put a check-off outside the range.
  const start = since ? format(subDays(since, 1), "yyyy-MM-dd") : null;
  const end = format(endOfWeek(subWeeks(startOfWeek(new Date(), { weekStartsOn: 0 }), 1), { weekStartsOn: 0 }), "yyyy-MM-dd");
  const { data: completions } = useQuery<AdminTaskCompletion[]>({
    // The page's check and uncheck refresh every query under this key, this one included.
    queryKey: ["/api/admin-tasks/completions/by-week", start, end],
    queryFn: async () => {
      const res = await fetch(`/api/admin-tasks/completions/by-week?start=${start}&end=${end}`);
      if (!res.ok) throw new Error("Failed to fetch prior completions");
      return res.json();
    },
    enabled: allowed && start !== null,
    staleTime: 60_000,
  });
  return useMemo(() => (allowed && tasks && completions ? overdueInstances(tasks, completions) : []), [allowed, tasks, completions, end]);
}
