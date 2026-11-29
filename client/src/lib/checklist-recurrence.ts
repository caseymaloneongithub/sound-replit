import { addWeeks, endOfWeek, format, startOfDay, startOfWeek, getDay, getDate, getMonth, eachDayOfInterval } from "date-fns";
import type { AdminTask } from "@shared/schema";

/**
 * When is a checklist task due, and which of its past dates were never checked off?
 * Shared by the Weekly Checklist page and the sidebar's overdue-count badge — one copy of
 * the rules, so the badge and the page can never disagree about what counts as overdue.
 */

/**
 * The one day a one-time task is for. It stores a month and a day but no year, so the
 * year is the one that puts the date nearest to the day the task was made: a task made in
 * December for January 15 means next month, and one made the day after its date means
 * yesterday. A start date, when it has one, decides instead: the first such date on or
 * after it. (Before 2026-11-29 a one-time task came due again on that date every year.)
 */
export function oneTimeDate(task: AdminTask): Date | null {
  const made = task.createdAt ? startOfDay(new Date(task.createdAt)) : null;
  // No date of its own: it is for the day it was made.
  if (!(task.dayOfMonth && task.monthOfYear)) return made;
  const on = (year: number) => new Date(year, task.monthOfYear! - 1, task.dayOfMonth!);
  if (task.startDate) {
    const start = startOfDay(new Date(task.startDate));
    const sameYear = on(start.getFullYear());
    return sameYear >= start ? sameYear : on(start.getFullYear() + 1);
  }
  const near = made ?? startOfDay(new Date());
  const away = (d: Date) => Math.abs(d.getTime() - near.getTime());
  const year = near.getFullYear();
  return [on(year - 1), on(year), on(year + 1)].reduce((best, d) => (away(d) < away(best) ? d : best));
}

export function isTaskDueOnDate(task: AdminTask, date: Date): boolean {
  // Check if date is within task's start/end date range
  if (task.startDate) {
    const startDate = startOfDay(new Date(task.startDate));
    if (date < startDate) return false;
  }
  if (task.endDate) {
    const endDate = startOfDay(new Date(task.endDate));
    if (date > endDate) return false;
  }

  const dayOfWeek = getDay(date);
  const dayOfMonth = getDate(date);
  const month = getMonth(date) + 1; // getMonth returns 0-11

  switch (task.recurrence) {
    case "daily":
      return true;
    case "weekly":
      return task.dayOfWeek === dayOfWeek;
    case "monthly":
      return task.dayOfMonth === dayOfMonth;
    case "quarterly": {
      // Quarters: Jan (1), Apr (4), Jul (7), Oct (10)
      const quarterMonths = [1, 4, 7, 10];
      return quarterMonths.includes(month) && task.dayOfMonth === dayOfMonth;
    }
    case "yearly":
      return task.monthOfYear === month && task.dayOfMonth === dayOfMonth;
    case "one-time": {
      const day = oneTimeDate(task);
      return !!day && day.getTime() === startOfDay(date).getTime();
    }
    default:
      return false;
  }
}

export function isTaskDueInWeek(task: AdminTask, weekStart: Date, weekEnd: Date): boolean {
  const daysInWeek = eachDayOfInterval({ start: weekStart, end: weekEnd });
  return daysInWeek.some((day) => isTaskDueOnDate(task, day));
}

export function getTaskDueDateInWeek(task: AdminTask, weekStart: Date, weekEnd: Date): Date | null {
  const daysInWeek = eachDayOfInterval({ start: weekStart, end: weekEnd });
  return daysInWeek.find((day) => isTaskDueOnDate(task, day)) || null;
}

/** A check-off as the lists need it: which task, and the due date it was recorded for. */
type CheckOff = { taskId: string; instanceDate: Date | string };

const dayKey = (d: Date) => format(d, "yyyy-MM-dd");

/**
 * The calendar day a check-off was recorded for, wherever it was recorded and wherever it
 * is read. The page stores a due date as midnight on the device that ticked the box, so a
 * task ticked in New York is stored three hours earlier than the same date ticked in
 * Arizona; comparing local midnights made it read as unticked from the other place (8 of
 * the first 31 check-offs were stored on another zone's midnight).
 * Midnight anywhere is within twelve hours of that date's midnight UTC, so half a day
 * later is always still the same date in UTC.
 */
export function completionDay(c: CheckOff): string {
  return new Date(new Date(c.instanceDate).getTime() + 12 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** The check-off recorded for a task on the day it was due, if there is one. */
export function findCompletion<T extends CheckOff>(completions: T[], taskId: string, due: Date): T | undefined {
  const day = dayKey(due);
  return completions.find((c) => c.taskId === taskId && completionDay(c) === day);
}

/**
 * The first day a repeating task can be missed: its start date, or the day it was made
 * when it has none. Without this a task made today counted as missed in every earlier
 * week (Payroll, made 2026-09-06 with no start date, read as missed back to 2025).
 */
export function taskBegins(task: AdminTask): Date {
  return startOfDay(new Date(task.startDate ?? task.createdAt));
}

export type OverdueItem = { task: AdminTask; dueDate: Date };

/** The earliest day any active task could have been missed: how far back check-offs have to be read. */
export function overdueSince(tasks: AdminTask[]): Date | null {
  const days = tasks
    .filter((t) => t.isActive)
    .map((t) => (t.recurrence === "one-time" ? oneTimeDate(t) ?? taskBegins(t) : taskBegins(t)).getTime());
  return days.length ? new Date(Math.min(...days)) : null;
}

/**
 * Every date an active task came due before this week and was never checked off, oldest
 * first. Nothing drops off with age (owner, 2026-11-29: "Incomplete tasks from prior weeks
 * doesn't have all of them. Do them runoff after a while?" — it used to look back four
 * weeks, and an unfiled quarterly report left the list a month after it was due). A miss
 * stays until it is checked off or its task is switched off. As on the weekly list, a
 * task counts once in a week, on the first day it was due.
 */
export function overdueInstances(tasks: AdminTask[], completions: CheckOff[], now: Date = new Date()): OverdueItem[] {
  const thisWeek = startOfWeek(now, { weekStartsOn: 0 });
  const done = new Set(completions.map((c) => `${c.taskId}|${completionDay(c)}`));
  const missed = (task: AdminTask, due: Date) => !done.has(`${task.id}|${dayKey(due)}`);
  const out: OverdueItem[] = [];
  for (const task of tasks) {
    if (!task.isActive) continue;
    if (task.recurrence === "one-time") {
      // Its one date counts even when the task was written down after it.
      const due = oneTimeDate(task);
      if (due && due < thisWeek && isTaskDueOnDate(task, due) && missed(task, due)) out.push({ task, dueDate: due });
      continue;
    }
    const begins = taskBegins(task);
    for (let week = startOfWeek(begins, { weekStartsOn: 0 }); week < thisWeek; week = addWeeks(week, 1)) {
      const due = getTaskDueDateInWeek(task, week, endOfWeek(week, { weekStartsOn: 0 }));
      if (due && due >= begins && missed(task, due)) out.push({ task, dueDate: due });
    }
  }
  return out.sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime() || a.task.displayOrder - b.task.displayOrder);
}
