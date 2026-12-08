"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { format } from "date-fns";
import { Repeat, Search, ChevronDown, Clock3, CalendarClock, Link2, X, Loader2, Plus, Circle } from "lucide-react";

import { validateEventRecurrence, type EventRecurrence } from "@/lib/event-series";
import { MAX_SUBTASKS_PER_TASK } from "@/lib/constants";
import { parseTaskTitleAndSubtasks } from "@/lib/parser_keyword_resolver";

import { cn } from "@/lib/utils";
import { TaskDateTimePicker } from "@/components/ui/task-date-time-picker";
import type { CalendarItem } from "./model";
import { statusDotClass } from "./tints";

const PICKER_WIDTH = 380;
const PICKER_MAX_HEIGHT = 520;

export interface CalendarTaskDraft {
    recurrence?: EventRecurrence;
    subtasks: string[];
    startMs: number;
    endMs: number;
}

interface BlockTaskPickerProps {
    anchor: DOMRect;
    startMs: number;
    endMs: number;
    items: CalendarItem[];
    onPick: (item: CalendarItem, range?: { startMs: number; endMs: number }) => void;
    onRangeChange?: (startMs: number, endMs: number) => void;
    onClose: () => void;
    onCreate: (title: string, deadlineIso: string, existingTaskId?: string, draft?: CalendarTaskDraft) => Promise<{ error?: string; taskId?: string }>;
}

export function BlockTaskPicker({ anchor, startMs, endMs, items, onPick, onClose, onCreate, onRangeChange }: BlockTaskPickerProps) {
    const [frequency, setFrequency] = useState("NONE");
    const [repeatInterval, setRepeatInterval] = useState(1);
    const [repeatEnd, setRepeatEnd] = useState("never");
    const [until, setUntil] = useState(() => format(startMs, "yyyy-MM-dd"));
    const [count, setCount] = useState(10);
    const [weekdays, setWeekdays] = useState([new Date(startMs).getDay()]);
    const [query, setQuery] = useState("");
    const [attaching, setAttaching] = useState(false);
    const [deadlineOpen, setDeadlineOpen] = useState(false);
    const [title, setTitle] = useState("");
    const [subtasks, setSubtasks] = useState<string[]>([]);
    const [startTime, setStartTime] = useState(() => format(startMs, "HH:mm"));
    const [endTime, setEndTime] = useState(() => format(endMs, "HH:mm"));
    const subtaskRefs = useRef<Array<HTMLInputElement | null>>([]);
    const resolveRange = (startValue: string, endValue: string) => {
        if (!/^\d{2}:\d{2}$/.test(startValue) || !/^\d{2}:\d{2}$/.test(endValue)) return null;
        const start = new Date(startMs);
        const end = new Date(startMs);
        const [startHour, startMinute] = startValue.split(":").map(Number);
        const [endHour, endMinute] = endValue.split(":").map(Number);
        start.setHours(startHour, startMinute, 0, 0);
        end.setHours(endHour, endMinute, 0, 0);
        if (endValue === "00:00") end.setDate(end.getDate() + 1);
        return end.getTime() > start.getTime() ? { startMs: start.getTime(), endMs: end.getTime() } : null;
    };
    const range = resolveRange(startTime, endTime);
    const effectiveEndMs = range?.endMs ?? endMs;
    const updateTime = (which: "start" | "end", value: string) => {
        if (which === "start") setStartTime(value); else setEndTime(value);
        const next = resolveRange(which === "start" ? value : startTime, which === "end" ? value : endTime);
        if (next) onRangeChange?.(next.startMs, next.endMs);
    };
    const addSubtask = () => {
        if (subtasks.length >= MAX_SUBTASKS_PER_TASK) return;
        const index = subtasks.length;
        setSubtasks((current) => [...current, ""]);
        requestAnimationFrame(() => subtaskRefs.current[index]?.focus());
    };
    const pickExisting = (item: CalendarItem) => {
        if (!range) { setError("End time must be after the start time."); return; }
        onPick(item, range);
    };
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [savedTaskId, setSavedTaskId] = useState<string>();
    const [deadline, setDeadline] = useState(() => {
        const dayEnd = new Date(endMs);
        dayEnd.setHours(23, 59, 0, 0);
        return format(Math.max(dayEnd.getTime(), Date.now() + 60 * 60 * 1000), "yyyy-MM-dd'T'HH:mm");
    });
    const [activeIndex, setActiveIndex] = useState(0);
    const rootRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    const eligible = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return items
            .filter((item) => item.deadlineMs >= effectiveEndMs)
            .filter((item) => !needle || item.title.toLowerCase().includes(needle));
    }, [effectiveEndMs, items, query]);

    const tooLate = useMemo(() => items.filter((item) => item.deadlineMs < effectiveEndMs).length, [effectiveEndMs, items]);

    useEffect(() => {
        inputRef.current?.focus();
    }, []);

    useEffect(() => {
        const onDown = (event: PointerEvent) => {
            if (!saving && !rootRef.current?.contains(event.target as Node)) onClose();
        };
        window.addEventListener("pointerdown", onDown);
        return () => window.removeEventListener("pointerdown", onDown);
    }, [onClose, saving]);

    const width = Math.min(PICKER_WIDTH, window.innerWidth - 24);
    const maxHeight = Math.min(PICKER_MAX_HEIGHT, window.innerHeight - 24);
    const fitsRight = anchor.right + 12 + width < window.innerWidth;
    const left = fitsRight ? anchor.right + 12 : Math.max(12, Math.min(anchor.left - 12 - width, window.innerWidth - width - 12));
    const top = Math.max(12, Math.min(anchor.top, window.innerHeight - maxHeight - 12));
    const clampedIndex = Math.min(activeIndex, Math.max(0, eligible.length - 1));

    return (
        <div
            ref={rootRef}
            onKeyDown={(event) => {
                if (event.key === "Escape") {
                    event.stopPropagation();
                    if (!saving) {
                        if (deadlineOpen) setDeadlineOpen(false);
                        else if (attaching) setAttaching(false);
                        else onClose();
                    }
                }
            }}
            role="dialog"
            aria-label="Create an event for this block"
            className="fixed z-[60] flex flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-xl shadow-black/40"
            style={{ left, top, width, maxHeight }}
        >
            <div className="flex shrink-0 items-center justify-between px-5 pb-1 pt-3">
                <span className="text-[11px] font-medium uppercase tracking-wider text-slate-500">New event</span>
                <button type="button" aria-label="Close event composer" disabled={saving} onClick={onClose} className="flex h-7 w-7 items-center justify-center rounded-full text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-50"><X size={16} /></button>
            </div>
            <form className="min-h-0 overflow-y-auto px-5 pb-4"
                    onSubmit={async (event) => {
                        event.preventDefault();
                        if (saving || !title.trim()) return;
                        if (!range) { setError("End time must be after the start time."); return; }
                        const parsed = parseTaskTitleAndSubtasks(title);
                        const allSubtasks = [...parsed.subtasks, ...subtasks.map((value) => value.trim()).filter(Boolean)];
                        if (allSubtasks.length > MAX_SUBTASKS_PER_TASK) { setError(`An event can have at most ${MAX_SUBTASKS_PER_TASK} subtasks.`); return; }
                        const deadlineMs = new Date(deadline).getTime();
                        if (!Number.isFinite(deadlineMs) || deadlineMs < effectiveEndMs || deadlineMs <= Date.now()) {
                            setError("Choose a future deadline at or after this block ends.");
                            return;
                        }
                        const recurrence: EventRecurrence | undefined = frequency === "NONE" ? undefined : {
                            frequency: frequency as EventRecurrence["frequency"], interval: repeatInterval,
                            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                            ...(frequency === "WEEKLY" ? { days_of_week: weekdays } : {}),
                            ...(repeatEnd === "date" ? { until } : repeatEnd === "count" ? { count } : {}),
                        };
                        const repeatError = recurrence ? validateEventRecurrence(recurrence) : null;
                        if (repeatError) { setError(repeatError); return; }
                        setSaving(true);
                        setError(null);
                        try {
                            const result = await onCreate(parsed.title, new Date(deadlineMs).toISOString(), savedTaskId, { ...range, subtasks: allSubtasks, recurrence });
                            if (result.taskId) setSavedTaskId(result.taskId);
                            if (result.error) setError(result.error);
                        } catch {
                            setError("Could not create event. Please try again.");
                        } finally {
                            setSaving(false);
                        }
                    }}
            >
                <label className="block">
                    <span className="sr-only">Event title</span>
                    <input ref={inputRef} required maxLength={500} disabled={saving || Boolean(savedTaskId)} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Event title" className="mb-5 w-full border-b-2 border-slate-700 bg-transparent py-2 text-xl font-medium text-slate-100 outline-none placeholder:text-slate-500 focus:border-blue-400" />
                </label>
                <div className="mb-5 space-y-1">
                    {subtasks.map((subtask, index) => (
                        <div key={index} className="flex items-center gap-2">
                            <Circle size={13} className="shrink-0 text-slate-600" />
                            <input ref={(element) => { subtaskRefs.current[index] = element; }} aria-label={`Subtask ${index + 1}`} maxLength={500} disabled={saving || Boolean(savedTaskId)} value={subtask} onChange={(event) => setSubtasks((current) => current.map((value, row) => row === index ? event.target.value : value))} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addSubtask(); } }} placeholder="Add a subtask" className="min-w-0 flex-1 border-b border-slate-800 bg-transparent py-1.5 text-sm text-slate-200 outline-none focus:border-blue-400" />
                            <button type="button" aria-label={`Remove subtask ${index + 1}`} disabled={saving || Boolean(savedTaskId)} onClick={() => setSubtasks((current) => current.filter((_, row) => row !== index))} className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-200"><X size={13} /></button>
                        </div>
                    ))}
                    <button type="button" disabled={saving || Boolean(savedTaskId) || subtasks.length >= MAX_SUBTASKS_PER_TASK} onClick={addSubtask} className="flex items-center gap-2 py-1.5 text-xs text-slate-400 hover:text-blue-300 disabled:opacity-40"><Plus size={14} /> Add subtask</button>
                </div>
                <div className="mb-4 flex items-start gap-3">
                    <Clock3 size={17} className="mt-0.5 shrink-0 text-slate-500" />
                    <div className="min-w-0 text-sm text-slate-200">
                        <div>{format(startMs, "EEEE, MMMM d")}</div>
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs tabular-nums">
                            <input type="time" aria-label="Start time" required disabled={saving} value={startTime} onChange={(event) => updateTime("start", event.target.value)} className="w-[104px] rounded-md border border-slate-700 bg-slate-950/40 px-2 py-1.5 text-slate-200 outline-none focus:border-blue-400 [color-scheme:dark]" />
                            <span className="text-slate-500">–</span>
                            <input type="time" aria-label="End time" required disabled={saving} value={endTime} onChange={(event) => updateTime("end", event.target.value)} className="w-[104px] rounded-md border border-slate-700 bg-slate-950/40 px-2 py-1.5 text-slate-200 outline-none focus:border-blue-400 [color-scheme:dark]" />
                            {range && <span className="text-slate-500">{Math.round((range.endMs - range.startMs) / 60000)} min</span>}
                        </div>
                    </div>
                </div>
                <div className="mb-4 flex items-start gap-3">
                    <CalendarClock size={17} className="mt-1 shrink-0 text-slate-500" />
                    <div className="min-w-0 flex-1 text-xs text-slate-400">
                        Accountability deadline
                        <button type="button" disabled={saving || Boolean(savedTaskId)} aria-expanded={deadlineOpen} aria-controls="block-deadline-picker" onClick={() => setDeadlineOpen((open) => !open)} className="mt-1 flex w-full items-center justify-between rounded-md border border-slate-800 bg-slate-950/40 px-2 py-1.5 text-left text-sm text-slate-200 focus:outline-none focus:border-blue-400 disabled:opacity-50">
                            <span>{format(new Date(deadline), "MMM d, yyyy HH:mm")}</span>
                            <CalendarClock size={16} />
                        </button>
                        {deadlineOpen && <div id="block-deadline-picker" className="mt-2 rounded-md border border-slate-800 bg-slate-950 p-3">
                            <TaskDateTimePicker deadlineOnly deadlineValue={deadline} eventStartValue="" onDeadlineValueChange={setDeadline} onEventStartValueChange={() => {}} className="!grid-cols-1 gap-3" />
                        </div>}
                    </div>
                </div>
                <div className="mb-4 flex items-start gap-3">
                    <Repeat size={17} className="mt-2 shrink-0 text-slate-500" />
                    <div className="min-w-0 flex-1 space-y-2 text-sm text-slate-200">
                        <select aria-label="Repeat" disabled={saving} value={frequency} onChange={(event) => setFrequency(event.target.value)} className="w-full rounded-md border border-slate-800 bg-slate-950 p-2">
                            <option value="NONE">Does not repeat</option><option value="DAILY">Daily</option><option value="WEEKDAYS">Every weekday</option><option value="WEEKLY">Weekly</option><option value="MONTHLY">Monthly</option><option value="YEARLY">Yearly</option>
                        </select>
                        {frequency !== "NONE" && <>
                            {frequency !== "WEEKDAYS" && <label className="flex items-center gap-2 text-xs text-slate-400">Every <input aria-label="Repeat interval" type="number" min="1" max="366" value={repeatInterval} onChange={(event) => setRepeatInterval(Number(event.target.value))} className="w-16 rounded border border-slate-700 bg-slate-950 p-1" /> {frequency === "DAILY" ? "days" : frequency === "WEEKLY" ? "weeks" : frequency === "MONTHLY" ? "months" : "years"}</label>}
                            {frequency === "WEEKLY" && <div className="flex gap-1">{["S","M","T","W","T","F","S"].map((day,index)=><button type="button" key={index} aria-label={`Repeat on ${["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"][index]}`} aria-pressed={weekdays.includes(index)} onClick={()=>setWeekdays(current=>current.includes(index)?current.filter(value=>value!==index):[...current,index])} className={cn("h-7 w-7 rounded-full text-xs",weekdays.includes(index)?"bg-blue-400 text-slate-950":"bg-slate-800 text-slate-400")}>{day}</button>)}</div>}
                            <select aria-label="Repetition ends" value={repeatEnd} onChange={(event)=>setRepeatEnd(event.target.value)} className="rounded border border-slate-700 bg-slate-950 p-1 text-xs"><option value="never">Never ends</option><option value="date">Ends on date</option><option value="count">Ends after occurrences</option></select>
                            {repeatEnd === "date" && <input aria-label="Last repetition date" type="date" min={format(startMs,"yyyy-MM-dd")} value={until} onChange={(event)=>setUntil(event.target.value)} className="w-full rounded border border-slate-700 bg-slate-950 p-1 [color-scheme:dark]" />}
                            {repeatEnd === "count" && <input aria-label="Number of occurrences" type="number" min="1" max="10000" value={count} onChange={(event)=>setCount(Number(event.target.value))} className="w-24 rounded border border-slate-700 bg-slate-950 p-1" />}
                        </>}
                    </div>
                </div>
                <div className="border-y border-slate-800">
                    <button type="button" disabled={saving || Boolean(savedTaskId)} aria-expanded={attaching} aria-controls="existing-task-picker" onClick={() => setAttaching((value) => !value)} className="flex w-full items-center gap-3 py-3 text-left text-xs text-slate-400 hover:text-slate-100 disabled:opacity-50">
                        <Link2 size={16} className="shrink-0 text-slate-500" />
                        <span className="flex-1">Attach an existing event instead</span>
                        <ChevronDown size={14} className={cn("transition-transform", attaching && "rotate-180")} />
                    </button>
                    {attaching && (
                        <div id="existing-task-picker" className="pb-2">
                            <div className="mb-1 flex items-center gap-2 rounded-md border border-slate-800 bg-slate-950/60 px-2">
                                <Search size={14} className="shrink-0 text-slate-500" />
                                <input aria-label="Search existing events" value={query} onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }} onKeyDown={(event) => {
                                    if (event.key === "ArrowDown") { event.preventDefault(); setActiveIndex(Math.min(eligible.length - 1, clampedIndex + 1)); }
                                    if (event.key === "ArrowUp") { event.preventDefault(); setActiveIndex(Math.max(0, clampedIndex - 1)); }
                                    if (event.key === "Enter") { event.preventDefault(); const item = eligible[clampedIndex]; if (item) pickExisting(item); }
                                }} placeholder="Search events…" className="min-w-0 flex-1 bg-transparent py-2 text-xs text-slate-100 outline-none placeholder:text-slate-500" />
                            </div>
                            <div className="max-h-40 overflow-y-auto">
                                {eligible.length === 0 ? <p className="py-3 text-center text-xs text-slate-500">{query.trim() ? "No matching events." : "No active events due after this block."}</p> : eligible.map((item, index) => (
                                    <button key={item.key} type="button" onPointerEnter={() => setActiveIndex(index)} onClick={() => pickExisting(item)} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-2 text-left", index === clampedIndex ? "bg-slate-800" : "hover:bg-slate-800/60")}>
                                        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusDotClass(item.status))} />
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-sm text-slate-100">{item.title}</span>
                                            <span className="mt-0.5 flex items-center gap-1 text-[10px] text-slate-500">{item.isRecurring && <Repeat size={10} />}Due {format(item.deadlineMs, "EEE d MMM HH:mm")}</span>
                                        </span>
                                    </button>
                                ))}
                            </div>
                            {tooLate > 0 && <p className="px-2 pt-2 text-[10px] text-slate-500">{tooLate} hidden — due before this block ends</p>}
                        </div>
                    )}
                </div>
                {error && <p role="alert" className="mt-3 text-xs text-red-300">{error}</p>}
                <div className="mt-4 flex items-center justify-end gap-3">
                    <button type="button" disabled={saving} onClick={onClose} className="rounded-full px-3 py-2 text-xs text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-50">Cancel</button>
                    <button type="submit" disabled={saving || !title.trim()} className="flex items-center gap-1.5 rounded-full bg-blue-400 px-5 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-blue-300 disabled:opacity-40">{saving && <Loader2 size={13} className="animate-spin" />}{saving ? "Saving…" : savedTaskId ? "Retry scheduling" : "Save"}</button>
                </div>
            </form>
        </div>
    );
}
