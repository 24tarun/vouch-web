"use client";

import { useMemo } from "react";
import { addDays, addMonths, format, startOfMonth, startOfYear } from "date-fns";
import { localDayKey, startOfWeekMonday } from "@/lib/calendar/grid";
import { cn } from "@/lib/utils";
import type { CalendarView } from "@/lib/calendar/views";
import { blockItemKey, type WeekModel } from "./model";
import { blockFillColor } from "./tints";

interface Props {
    view: "month" | "year" | "schedule";
    anchor: Date;
    rangeStart: Date;
    rangeEnd: Date;
    now: Date;
    weekends: boolean;
    model: WeekModel;
    onOpenDate: (date: Date, view: CalendarView) => void;
    onEventClick: (id: string, anchor: DOMRect) => void;
}
function monthDays(month: Date, weekends: boolean): Date[] {
    const first = startOfWeekMonday(startOfMonth(month));
    return Array.from({ length: 42 }, (_, day) => addDays(first, day)).filter((date) => weekends || (date.getDay() !== 0 && date.getDay() !== 6));
}
export function CalendarOverview({ view, anchor, rangeStart, rangeEnd, now, weekends, model, onOpenDate, onEventClick }: Props) {
    const entries = useMemo(() => model.blocks.flatMap((block) => {
        const item = model.itemsByKey.get(blockItemKey(block));
        return item ? [{ block, item, start: Date.parse(block.start_at), end: Date.parse(block.end_at) }] : [];
    }).sort((a, b) => a.start - b.start || a.item.title.localeCompare(b.item.title)), [model]);
    const eventsOn = (day: Date) => entries.filter((entry) => entry.start < addDays(day, 1).getTime() && entry.end > day.getTime());
    const today = localDayKey(now);
    const weekdays = weekends ? ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] : ["Mon", "Tue", "Wed", "Thu", "Fri"];
    const columns = weekends ? 7 : 5;

    if (view === "schedule") {
        const days: Date[] = [];
        for (let day = new Date(rangeStart); day < rangeEnd; day = addDays(day, 1)) {
            if ((weekends || (day.getDay() !== 0 && day.getDay() !== 6)) && eventsOn(day).length) days.push(day);
        }
        return <div className="calendar-scrollbar min-h-0 flex-1 overflow-y-auto border-t border-slate-800">
            {days.length === 0 && <p className="py-20 text-center text-sm text-slate-500">No events in this date range.</p>}
            {days.map((day) => <section key={localDayKey(day)} className="flex gap-4 border-b border-slate-800/70 py-5 sm:gap-8">
                <button type="button" onClick={() => onOpenDate(day, "day")} className="flex w-16 shrink-0 flex-col items-center self-start rounded-lg py-1 outline-none hover:bg-slate-900 focus-visible:ring-2 focus-visible:ring-blue-400 sm:w-24">
                    <span className="text-[11px] uppercase tracking-wider text-slate-500">{format(day, "EEE · MMM")}</span>
                    <span className={cn("mt-1 flex h-10 w-10 items-center justify-center rounded-full text-2xl", localDayKey(day) === today ? "bg-blue-400 text-slate-950" : "text-slate-200")}>{format(day, "d")}</span>
                </button>
                <div className="min-w-0 flex-1 space-y-1">{eventsOn(day).map(({ block, item, start, end }) => <button key={block.id} type="button" onClick={(event) => onEventClick(block.id, event.currentTarget.getBoundingClientRect())} className="flex w-full flex-wrap items-center gap-x-5 gap-y-1 rounded-lg px-3 py-3 text-left outline-none hover:bg-slate-900 focus-visible:ring-2 focus-visible:ring-blue-400">
                    <span className="w-28 shrink-0 text-xs tabular-nums text-slate-400">{start < day.getTime() ? "Continues" : format(start, "HH:mm")} – {format(end, end > addDays(day, 1).getTime() ? "d MMM HH:mm" : "HH:mm")}</span>
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: blockFillColor(block.color) }} />
                    <span className="min-w-0 flex-1 truncate text-sm text-slate-100">{item.title}</span>
                </button>)}</div>
            </section>)}
        </div>;
    }

    if (view === "year") return <div className="calendar-scrollbar grid min-h-0 flex-1 grid-cols-1 gap-8 overflow-y-auto border-t border-slate-800 py-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {Array.from({ length: 12 }, (_, index) => addMonths(startOfYear(anchor), index)).map((month) => <section key={month.toISOString()} className="px-2">
            <button type="button" onClick={() => onOpenDate(month, "month")} className="mb-4 rounded px-2 py-1 text-sm font-medium text-slate-200 outline-none hover:bg-slate-800 focus-visible:ring-2 focus-visible:ring-blue-400">{format(month, "MMMM")}</button>
            <div className="grid text-center" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
                {weekdays.map((day) => <span key={day} className="pb-2 text-[10px] text-slate-500">{day[0]}</span>)}
                {monthDays(month, weekends).map((day) => {
                    const count = eventsOn(day).length;
                    if (day.getMonth() !== month.getMonth()) return <span key={localDayKey(day)} className="h-9" />;
                    return <button key={localDayKey(day)} type="button" onClick={() => onOpenDate(day, "day")} aria-label={`${format(day, "EEEE d MMMM yyyy")}, ${count} event${count === 1 ? "" : "s"}`} className={cn("relative mx-auto flex h-9 w-8 items-center justify-center rounded-full text-xs outline-none hover:bg-slate-800 focus-visible:ring-2 focus-visible:ring-blue-400", localDayKey(day) === today ? "bg-blue-400 text-slate-950 hover:bg-blue-300" : "text-slate-300")}>
                        {format(day, "d")}{count > 0 && <span className={cn("absolute bottom-1 h-1 w-1 rounded-full", localDayKey(day) === today ? "bg-slate-950" : "bg-blue-400")} />}
                    </button>;
                })}
            </div>
        </section>)}
    </div>;

    return <div className="calendar-scrollbar flex min-h-0 flex-1 flex-col overflow-auto border-t border-slate-800">
        <div className="grid shrink-0 border-b border-slate-800" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>{weekdays.map((day) => <span key={day} className="py-3 text-center text-[11px] font-medium uppercase tracking-wide text-slate-500">{day}</span>)}</div>
        <div className="grid flex-1" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridTemplateRows: "repeat(6, minmax(92px, 1fr))" }}>
            {monthDays(anchor, weekends).map((day) => {
                const dayEvents = eventsOn(day);
                return <div key={localDayKey(day)} className={cn("min-w-0 border-b border-r border-slate-800 p-1.5 sm:p-2", day.getMonth() !== anchor.getMonth() && "bg-slate-900/20")}>
                    <button type="button" aria-label={`Open ${format(day, "d MMMM yyyy")}`} onClick={() => onOpenDate(day, "day")} className={cn("mb-1 flex h-7 w-7 items-center justify-center rounded-full text-xs outline-none hover:bg-slate-800 focus-visible:ring-2 focus-visible:ring-blue-400", localDayKey(day) === today ? "bg-blue-400 text-slate-950 hover:bg-blue-300" : day.getMonth() === anchor.getMonth() ? "text-slate-300" : "text-slate-600")}>{format(day, "d")}</button>
                    <div className="space-y-0.5">{dayEvents.slice(0, 3).map(({ block, item, start }) => <button key={block.id} type="button" title={`${format(start, "HH:mm")} ${item.title}`} onClick={(event) => onEventClick(block.id, event.currentTarget.getBoundingClientRect())} className="flex w-full items-center gap-1.5 rounded px-1 py-1 text-left text-[11px] outline-none hover:bg-slate-800 focus-visible:ring-2 focus-visible:ring-blue-400">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: blockFillColor(block.color) }} /><span className="hidden shrink-0 tabular-nums text-slate-500 lg:inline">{format(start, "HH:mm")}</span><span className="truncate text-slate-200">{item.title}</span>
                    </button>)}{dayEvents.length > 3 && <button type="button" onClick={() => onOpenDate(day, "day")} className="px-1 text-[10px] text-slate-400 hover:text-white">+{dayEvents.length - 3} more</button>}</div>
                </div>;
            })}
        </div>
    </div>;
}
