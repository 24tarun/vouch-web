import { addDays, addMonths, addYears, startOfDay, startOfMonth, startOfYear, format } from "date-fns";
import { startOfWeekMonday } from "./grid";

export const CALENDAR_VIEWS = [
    { value: "day", label: "Day", shortcut: "D" },
    { value: "week", label: "Week", shortcut: "W" },
    { value: "month", label: "Month", shortcut: "M" },
    { value: "year", label: "Year", shortcut: "Y" },
    { value: "schedule", label: "Schedule", shortcut: "A" },
    { value: "five-days", label: "5 days", shortcut: "X" },
] as const;
export type CalendarView = typeof CALENDAR_VIEWS[number]["value"];
export interface CalendarDisplayOptions { weekends: boolean }
export function isCalendarView(value: unknown): value is CalendarView {
    return CALENDAR_VIEWS.some((view) => view.value === value);
}
export function calendarViewRange(anchor: Date, view: CalendarView): { start: Date; end: Date } {
    if (view === "day") { const start = startOfDay(anchor); return { start, end: addDays(start, 1) }; }
    if (view === "month") { const start = startOfWeekMonday(startOfMonth(anchor)); return { start, end: addDays(start, 42) }; }
    if (view === "year") { const start = startOfYear(anchor); return { start, end: addYears(start, 1) }; }
    if (view === "schedule") { const start = startOfDay(anchor); return { start, end: addDays(start, 30) }; }
    const start = startOfWeekMonday(anchor);
    return { start, end: addDays(start, view === "five-days" ? 5 : 7) };
}
export function shiftCalendarView(anchor: Date, view: CalendarView, direction: number): Date {
    if (view === "month") return addMonths(startOfMonth(anchor), direction);
    if (view === "year") return addYears(startOfYear(anchor), direction);
    return addDays(anchor, direction * (view === "day" ? 1 : view === "schedule" ? 30 : 7));
}
export function calendarViewTitle(anchor: Date, view: CalendarView): string {
    if (view === "day") return format(anchor, "d MMMM yyyy");
    if (view === "month") return format(anchor, "MMMM yyyy");
    if (view === "year") return format(anchor, "yyyy");
    const { start, end } = calendarViewRange(anchor, view);
    const last = addDays(end, -1);
    return start.getMonth() === last.getMonth() ? `${format(start, "d")}–${format(last, "d MMM yyyy")}` : `${format(start, "d MMM")} – ${format(last, "d MMM yyyy")}`;
}
