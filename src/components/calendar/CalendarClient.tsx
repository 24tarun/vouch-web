"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { format } from "date-fns";
import { Pencil, ChevronLeft, ChevronRight, ExternalLink, Repeat, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { deleteTimeBlock, getCalendarWeek, setTimeBlockColor, updateTimeBlock, updateCalendarEvent, setCalendarEventColor, editCalendarEvent } from "@/actions/calendar";
import { createTaskSimple, postponeTask, ownerTempDeleteTask } from "@/actions/tasks";
import { addLocalDays, dateAtSlot, minutesIntoDay, SLOT_MINUTES, SLOTS_PER_DAY, startOfWeekMonday } from "@/lib/calendar/grid";
import { countBlocksPastDeadline } from "@/lib/calendar/pins";
import type { CalendarBlock, CalendarWeekData } from "@/lib/calendar/types";
import { subscribeRealtimeTaskChanges } from "@/lib/realtime-task-events";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";
import { BlockTaskPicker, type CalendarTaskDraft } from "./BlockTaskPicker";
import { blockItemKey, buildWeekModel, type CalendarItem } from "./model";
import { BLOCK_COLORS, statusDotClass } from "./tints";
import { WeekGrid, type SlotSelection } from "./WeekGrid";
import { EventEditorDialog } from "./EventEditorDialog";
import { CalendarViewMenu } from "./CalendarViewMenu";
import { CalendarOverview } from "./CalendarOverview";
import { CALENDAR_VIEWS, calendarViewRange, calendarViewTitle, shiftCalendarView, isCalendarView, type CalendarView, type CalendarDisplayOptions } from "@/lib/calendar/views";

const RELOAD_DEBOUNCE_MS = 400;
const NOW_TICK_MS = 30_000;

interface PickerState {
    selection: SlotSelection;
    anchor: DOMRect;
    startMs: number;
    endMs: number;
}

interface BlockPopoverState {
    blockId: string;
    anchor: DOMRect;
}

interface PostponeState {
    item: CalendarItem;
    newDeadlineMs: number;
    blocksRemoved: number;
}



export function CalendarClient({ userId, initial }: { userId: string; initial?: { weekStartIso: string; data: CalendarWeekData } }) {
    const [view, setView] = useState<CalendarView>("week");
    const [displayOptions, setDisplayOptions] = useState<CalendarDisplayOptions>({ weekends: true });
    const [viewMenuOpen, setViewMenuOpen] = useState(false);
    const [preferencesReady, setPreferencesReady] = useState(false);
    const [weekStart, setWeekStart] = useState<Date | null>(null);
    const [now, setNow] = useState<Date | null>(null);
    const [data, setData] = useState<CalendarWeekData | null>(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [hoveredKey, setHoveredKey] = useState<string | null>(null);
    const [picker, setPicker] = useState<PickerState | null>(null);
    const [blockPopover, setBlockPopover] = useState<BlockPopoverState | null>(null);
    const [editingEvent,setEditingEvent]=useState<{id:string;title:string;startMs:number;endMs:number;recurring:boolean;cancel?:boolean}|null>(null);
    const [savingColor, setSavingColor] = useState(false);
    const [postpone, setPostpone] = useState<PostponeState | null>(null);
    const [postponing, setPostponing] = useState(false);

    const visibleRange = useMemo(() => weekStart ? calendarViewRange(weekStart, view) : null, [weekStart, view]);
    const rangeRef = useRef(visibleRange);
    rangeRef.current = visibleRange;
    const requestIdRef = useRef(0);
    const dragActiveRef = useRef(false);
    const pendingMutationsRef = useRef(0);
    const reloadQueuedRef = useRef(false);
    const reloadTimerRef = useRef<number | null>(null);
    const blockPopoverRef = useRef<HTMLDivElement>(null);
    const weekStartRef = useRef<Date | null>(null);
    weekStartRef.current = visibleRange?.start ?? weekStart;
    const initialRef = useRef(initial);

    useEffect(() => {
        const current = new Date();
        setNow(current);
        setWeekStart(startOfWeekMonday(current));
        try {
            const saved = JSON.parse(window.localStorage.getItem(`calendar-view:${userId}`) || "null");
            if (saved && isCalendarView(saved.view)) {
                setView(saved.view);
                setWeekStart(current);
                setDisplayOptions((options) => ({
                    weekends: typeof saved.weekends === "boolean" ? saved.weekends : options.weekends,
                }));
            }
        } catch { /* Preferences are optional when browser storage is unavailable. */ }
        setPreferencesReady(true);
        const timer = window.setInterval(() => setNow(new Date()), NOW_TICK_MS);
        return () => window.clearInterval(timer);
    }, [userId]);

    useEffect(() => {
        if (!preferencesReady) return;
        try { window.localStorage.setItem(`calendar-view:${userId}`, JSON.stringify({ view, ...displayOptions })); } catch { /* Keep the calendar usable without storage. */ }
    }, [displayOptions, preferencesReady, userId, view]);

    const load = useCallback(async (options: { silent?: boolean } = {}) => {
        const range = rangeRef.current;
        if (!range) return;
        const requestId = ++requestIdRef.current;
        if (!options.silent) setLoading(true);
        let result: { data?: CalendarWeekData; error?: string };
        try { result = await getCalendarWeek(range.start.toISOString(), range.end.toISOString()); }
        catch { result = { error: "Could not load calendar. Please try again." }; }
        if (requestId !== requestIdRef.current) return;
        if (pendingMutationsRef.current > 0 || dragActiveRef.current) {
            reloadQueuedRef.current = true;
            setLoading(false);
            return;
        }
        setLoading(false);
        if (result.error || !result.data) {
            setLoadError(result.error || "Could not load calendar.");
            return;
        }
        setLoadError(null);
        setData(result.data);
        setNow(new Date());
    }, []);

    const scheduleReload = useCallback(() => {
        if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = window.setTimeout(() => {
            reloadTimerRef.current = null;
            if (dragActiveRef.current || pendingMutationsRef.current > 0) {
                reloadQueuedRef.current = true;
                return;
            }
            void load({ silent: true });
        }, RELOAD_DEBOUNCE_MS);
    }, [load]);

    const flushQueuedReload = useCallback(() => {
        if (reloadQueuedRef.current && !dragActiveRef.current && pendingMutationsRef.current === 0) {
            reloadQueuedRef.current = false;
            scheduleReload();
        }
    }, [scheduleReload]);

    useEffect(() => {
        if (!weekStart) return;
        setPicker(null);
        setBlockPopover(null);
        const seed = initialRef.current;
        initialRef.current = undefined;
        requestIdRef.current += 1;
        if (seed && view === "week" && seed.weekStartIso === rangeRef.current?.start.toISOString()) {
            setData(seed.data);
            return;
        }
        setData(null);
        void load();
    }, [load, weekStart, view]);

    useEffect(() => subscribeRealtimeTaskChanges(() => scheduleReload()), [scheduleReload]);
    useEffect(() => {
        if (!userId) return;
        const supabase = createClient();
        const channel = supabase
            .channel(`calendar-blocks:${userId}`)
            .on("postgres_changes", { event: "*", schema: "public", table: "task_time_blocks", filter: `user_id=eq.${userId}` }, () => scheduleReload())
            .subscribe();
        return () => {
            void supabase.removeChannel(channel);
        };
    }, [scheduleReload, userId]);

    useEffect(() => {
        const onFocus = () => scheduleReload();
        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
    }, [scheduleReload]);

    const model = useMemo(() => {
        if (!data || !visibleRange || !now) return null;
        return buildWeekModel(data, visibleRange.start, now, visibleRange.end);
    }, [data, now, visibleRange]);

    const changeView = useCallback((next: CalendarView) => {
        const current = new Date();
        const range = rangeRef.current;
        setWeekStart((anchor) => range && current >= range.start && current < range.end ? current : anchor ?? current);
        setView(next);
    }, []);
    const openDate = (date: Date, next: CalendarView) => { setWeekStart(date); setView(next); };

    const runMutation = useCallback(async <T,>(operation: () => Promise<T>): Promise<T> => {
        pendingMutationsRef.current += 1;
        try {
            return await operation();
        } finally {
            pendingMutationsRef.current -= 1;
            if (pendingMutationsRef.current === 0) {
                reloadQueuedRef.current = false;
                scheduleReload();
            }
        }
    }, [scheduleReload]);

    const replaceBlocks = useCallback((updater: (blocks: CalendarBlock[]) => CalendarBlock[]) => {
        setData((current) => (current ? { ...current, blocks: updater(current.blocks) } : current));
    }, []);

    const handleCreateSelection = useCallback((selection: SlotSelection, anchor: DOMRect) => {
        const start = weekStartRef.current;
        if (!start) return;
        const day = addLocalDays(start, selection.dayIndex);
        setBlockPopover(null);
        setPicker({
            selection,
            anchor,
            startMs: dateAtSlot(day, selection.startSlot).getTime(),
            endMs: dateAtSlot(day, selection.endSlot).getTime(),
        });
    }, []);

    const handlePick = useCallback(async (item: CalendarItem, range?: { startMs: number; endMs: number }) => {
        if (!picker) return;
        const { startMs, endMs } = range ?? picker;
        setPicker(null);
        const result = await runMutation(() => updateCalendarEvent(item.key, new Date(startMs).toISOString(), new Date(endMs).toISOString()));
        if (result.error) toast.error(result.error);
        else toast.success("Event rescheduled");
    }, [picker, runMutation]);

    const handleCreateTaskInBlock = async (title: string, deadlineIso: string, existingTaskId?: string, draft?: CalendarTaskDraft): Promise<{ error?: string; taskId?: string }> => {
        if (!picker) return { error: "Select a time block first." };
        return runMutation(async () => {
            const startIso = new Date(draft?.startMs ?? picker.startMs).toISOString();
            const endIso = new Date(draft?.endMs ?? picker.endMs).toISOString();
            if (existingTaskId) {
                const result = await updateCalendarEvent(existingTaskId, startIso, endIso);
                if (result.error) return { taskId: existingTaskId, error: result.error };
            } else {
                const result = await createTaskSimple(title, draft?.subtasks, deadlineIso, { startIso, endIso, recurrence:draft?.recurrence });
                if (result.error || !result.taskId) return { error: result.error || "Could not create event." };
            }
            setPicker(null);
            toast.success("Event created");
            return {};
        });
    };

    const handleBlockCommit = useCallback(async (blockId: string, startMs: number, endMs: number) => {
        if (blockId.startsWith("temp-")) return;
        if (blockId.startsWith("event:")) {
            const block = model?.blocks.find((entry) => entry.id === blockId);
            if (!block) return;
            const item=model?.itemsByKey.get(blockItemKey(block));
            if(item?.isRecurring){setEditingEvent({id:item.key,title:item.title,startMs,endMs,recurring:true});return;}
            const result = await runMutation(() => updateCalendarEvent(block.task_id!, new Date(startMs).toISOString(), new Date(endMs).toISOString()));
            if (result.error) toast.error(result.error);
            return;
        }
        let previous: CalendarBlock | undefined;
        replaceBlocks((blocks) => blocks.map((block) => {
            if (block.id !== blockId) return block;
            previous = block;
            return { ...block, start_at: new Date(startMs).toISOString(), end_at: new Date(endMs).toISOString() };
        }));
        const result = await runMutation(() => updateTimeBlock(blockId, new Date(startMs).toISOString(), new Date(endMs).toISOString()));
        if (result.error) {
            if (previous) {
                const restore = previous;
                replaceBlocks((blocks) => blocks.map((block) => (block.id === blockId ? restore : block)));
            }
            toast.error(result.error);
        }
    }, [model, replaceBlocks, runMutation]);

    const handleDeleteBlock = useCallback(async (blockId: string) => {
        setBlockPopover(null);
        if (blockId.startsWith("temp-")) return;
        if (blockId.startsWith("event:")) {
            const item = model?.itemsByKey.get(blockId.slice("event:".length));
            if (item?.isRecurring) { setEditingEvent({id:item.task.id,title:item.title,startMs:item.spanStartMs ?? item.deadlineMs,endMs:item.eventEndMs,recurring:true,cancel:true}); return; }
            const result = await runMutation(() => ownerTempDeleteTask(blockId.slice("event:".length)));
            if (result?.error) toast.error(result.error);
            return;
        }
        let removed: CalendarBlock | undefined;
        replaceBlocks((blocks) => blocks.filter((block) => {
            if (block.id === blockId) removed = block;
            return block.id !== blockId;
        }));
        const result = await runMutation(() => deleteTimeBlock(blockId));
        if (result.error) {
            if (removed) {
                const restore = removed;
                replaceBlocks((blocks) => [...blocks, restore]);
            }
            toast.error(result.error);
        }
    }, [model, replaceBlocks, runMutation]);

    const handleBlockColor = async (blockId: string, color: string | null) => {
        if (blockId.startsWith("event:")) {
            setSavingColor(true);
            try {
                const result = await runMutation(() => setCalendarEventColor(blockId.slice("event:".length), color));
                if (result.error) toast.error(result.error);
            } finally { setSavingColor(false); }
            return;
        }

        if (savingColor || blockId.startsWith("temp-")) return;
        setSavingColor(true);
        try {
            const result = await runMutation(() => setTimeBlockColor(blockId, color));
            if (result.block) {
                const saved = result.block;
                replaceBlocks((blocks) => blocks.map((block) => block.id === blockId ? saved : block));
            } else toast.error(result.error || "Could not update color.");
        } finally {
            setSavingColor(false);
        }
    };

    useEffect(() => {
        if (!blockPopover) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") setBlockPopover(null);
            if ((event.key === "Delete" || event.key === "Backspace") && !(event.target instanceof HTMLInputElement)) {
                event.preventDefault();
                void handleDeleteBlock(blockPopover.blockId);
            }
        };
        const onDown = (event: PointerEvent) => {
            if (blockPopoverRef.current?.contains(event.target as Node)) return;
            setBlockPopover(null);
        };
        window.addEventListener("keydown", onKey);
        window.addEventListener("pointerdown", onDown);
        return () => {
            window.removeEventListener("keydown", onKey);
            window.removeEventListener("pointerdown", onDown);
        };
    }, [blockPopover, handleDeleteBlock]);

    const handlePinDrop = useCallback((itemKey: string, newDeadlineMs: number) => {
        const item = model?.itemsByKey.get(itemKey);
        if (!item?.task || !model) return;
        if (item.lockReason) {
            toast.error(item.lockReason);
            return;
        }
        const ownBlocks = model.blocks.filter((block) => block.task_id === item.key);
        setPostpone({ item, newDeadlineMs, blocksRemoved: countBlocksPastDeadline(ownBlocks, newDeadlineMs) });
    }, [model]);

    const confirmPostpone = useCallback(async () => {
        if (!postpone) return;
        setPostponing(true);
        const result = await runMutation(() => postponeTask(postpone.item.key, new Date(postpone.newDeadlineMs).toISOString()));
        setPostponing(false);
        if (result && "error" in result && result.error) {
            toast.error(result.error);
            return;
        }
        toast.success(`Postponed to ${format(postpone.newDeadlineMs, "EEE dd/MM HH:mm")}`);
        setPostpone(null);
    }, [postpone, runMutation]);

    const handleDragActiveChange = useCallback((active: boolean) => {
        dragActiveRef.current = active;
        if (active) {
            setPicker(null);
            setBlockPopover(null);
        } else {
            flushQueuedReload();
        }
    }, [flushQueuedReload]);

    const handleBlockClick = useCallback((blockId: string, anchor: DOMRect) => {
        setPicker(null);
        setBlockPopover((current) => (current?.blockId === blockId ? null : { blockId, anchor }));
    }, []);

    const handleInvalidDrop = useCallback((message: string) => toast.error(message), []);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || viewMenuOpen) return;
            if (target?.closest("input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu']")) return;
            if (picker || postpone || dragActiveRef.current) return;
            const nextView = CALENDAR_VIEWS.find((entry) => entry.shortcut.toLowerCase() === event.key.toLowerCase());
            if (nextView) { event.preventDefault(); changeView(nextView.value); }
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                setWeekStart((current) => current ? shiftCalendarView(current, view, event.key === "ArrowLeft" ? -1 : 1) : current);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [picker, postpone, changeView, view, viewMenuOpen]);

    if (!weekStart || !now || !visibleRange) {
        return <div data-calendar-page className="h-[calc(100dvh-3.5rem-1px-env(safe-area-inset-top))] animate-pulse bg-slate-900/60" />;
    }

    const isCurrentWeek = calendarViewTitle(now, view) === calendarViewTitle(weekStart, view);
    const popoverBlock = blockPopover && model ? model.blocks.find((block) => block.id === blockPopover.blockId) : null;
    const popoverItem = popoverBlock && model ? model.itemsByKey.get(blockItemKey(popoverBlock)) : null;

    return (
        <div data-calendar-page className="flex h-[calc(100dvh-3.5rem-1px-env(safe-area-inset-top))] min-h-[560px] flex-col px-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:px-6">
            <div className="flex min-h-20 shrink-0 flex-wrap items-center gap-1">
                <button
                    type="button"
                    aria-label={`Previous ${view === "five-days" ? "week" : view === "schedule" ? "30 days" : view}`}
                    onClick={() => setWeekStart(shiftCalendarView(weekStart, view, -1))}
                    className="flex h-9 w-9 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-800 hover:text-white"
                >
                    <ChevronLeft className="h-[18px] w-[18px]" />
                </button>
                <button
                    type="button"
                    aria-label={`Next ${view === "five-days" ? "week" : view === "schedule" ? "30 days" : view}`}
                    onClick={() => setWeekStart(shiftCalendarView(weekStart, view, 1))}
                    className="flex h-9 w-9 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-800 hover:text-white"
                >
                    <ChevronRight className="h-[18px] w-[18px]" />
                </button>
                <h1 className="ml-3 text-lg font-medium tracking-tight text-slate-100 sm:text-xl">{calendarViewTitle(weekStart, view)}</h1>
                {(
                    <button
                        type="button"
                        onClick={() => setWeekStart(new Date())}
                        className={cn("ml-3 rounded-lg border border-slate-800 px-3 py-1.5 text-xs font-medium transition-colors hover:bg-slate-800", isCurrentWeek ? "text-slate-400" : "text-slate-100")}
                    >
                        Today
                    </button>
                )}
                <CalendarViewMenu view={view} options={displayOptions} onViewChange={changeView} onOptionsChange={(options) => { setDisplayOptions(options); setPicker(null); setBlockPopover(null); }} onOpenChange={setViewMenuOpen} />
                {loading && <span className="ml-3 font-mono text-[10px] uppercase tracking-wider text-slate-600">Loading…</span>}
            </div>

            {loadError && !model ? (
                <div className="rounded-lg border border-slate-900 py-16 text-center">
                    <p className="text-base text-red-400">{loadError}</p>
                    <button type="button" className="mt-3 text-sm text-slate-300 hover:text-white" onClick={() => void load()}>
                        Retry
                    </button>
                </div>
            ) : model && (view === "month" || view === "year" || view === "schedule") ? (
                <CalendarOverview view={view} anchor={weekStart} rangeStart={visibleRange.start} rangeEnd={visibleRange.end} now={now} weekends={displayOptions.weekends} model={model} onOpenDate={openDate} onEventClick={handleBlockClick} />
            ) : model ? (
                <WeekGrid
                    key={`${view}:${displayOptions.weekends}`}
                    dayCount={view === "day" ? 1 : view === "five-days" || !displayOptions.weekends ? 5 : 7}
                    weekStart={visibleRange.start}
                    now={now}
                    model={model}
                    hoveredKey={hoveredKey}
                    onHoverKey={setHoveredKey}
                    selectedBlockId={blockPopover?.blockId ?? null}
                    pendingSelection={picker?.selection ?? null}
                    onCreateSelection={handleCreateSelection}
                    onBlockCommit={handleBlockCommit}
                    onBlockClick={handleBlockClick}
                    onPinDrop={handlePinDrop}
                    onDragActiveChange={handleDragActiveChange}
                    onInvalidDrop={handleInvalidDrop}
                />
            ) : (
                <div className="min-h-0 flex-1 animate-pulse bg-slate-900/60" />
            )}

            {picker && model && (
                <BlockTaskPicker
                    anchor={picker.anchor}
                    startMs={picker.startMs}
                    endMs={picker.endMs}
                    items={model.plannable}
                    onCreate={handleCreateTaskInBlock}
                    onRangeChange={(startMs, endMs) => setPicker((current) => current ? {
                        ...current,
                        startMs,
                        endMs,
                        selection: {
                            ...current.selection,
                            startSlot: minutesIntoDay(new Date(startMs)) / SLOT_MINUTES,
                            endSlot: minutesIntoDay(new Date(endMs)) === 0 ? SLOTS_PER_DAY : minutesIntoDay(new Date(endMs)) / SLOT_MINUTES,
                        },
                    } : current)}
                    onPick={(item, range) => void handlePick(item, range)}
                    onClose={() => setPicker(null)}
                />
            )}

            {editingEvent && <EventEditorDialog {...editingEvent} onClose={()=>setEditingEvent(null)} onSave={async(draft)=>{ const result=await runMutation(()=>editCalendarEvent(editingEvent.id,draft)); return result.error ?? null; }} />}

            {blockPopover && popoverBlock && popoverItem && (
                <div
                    ref={blockPopoverRef}
                    className="fixed z-[60] w-[min(18rem,calc(100vw-16px))] rounded-lg border border-slate-800 bg-slate-900 p-3 shadow-xl shadow-black/60"
                    style={{
                        top: Math.max(8, Math.min(blockPopover.anchor.top, window.innerHeight - 235)),
                        left: blockPopover.anchor.right + 8 + Math.min(288, window.innerWidth - 16) < window.innerWidth
                            ? blockPopover.anchor.right + 8
                            : Math.max(8, blockPopover.anchor.left - 8 - Math.min(288, window.innerWidth - 16)),
                    }}
                >
                    <div className="flex items-start gap-2">
                        <span className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", statusDotClass(popoverItem.status))} />
                        <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium text-white">{popoverItem.title}</div>
                            <div className="font-mono text-[11px] text-slate-400">
                                {format(Date.parse(popoverBlock.start_at), "EEE dd/MM HH:mm")}–{format(Date.parse(popoverBlock.end_at), "HH:mm")}
                            </div>
                            <div className="mt-0.5 flex items-center gap-1 font-mono text-[10px] text-slate-500">
                                {popoverItem.isRecurring && <Repeat className="h-2.5 w-2.5" />}
                                Due {format(popoverItem.deadlineMs, "EEE dd/MM HH:mm")}
                                {!popoverItem.open && ` · ${popoverItem.status.replace(/_/g, " ").toLowerCase()}`}
                            </div>
                        </div>
                    </div>
                    <div className="mt-3 border-t border-slate-700 pt-3">
                        <div className="mb-2 text-xs text-slate-400">Event color</div>
                        <div className="flex justify-between gap-1" role="group" aria-label="Event color">
                            {BLOCK_COLORS.map((color) => <button key={color.name} type="button" disabled={savingColor} aria-label={color.name === "purple" ? "violet" : color.name} aria-pressed={popoverBlock.color === color.name || (color.name === "blue" && !popoverBlock.color)} title={color.name === "purple" ? "violet" : color.name} onClick={() => void handleBlockColor(popoverBlock.id, color.name === "blue" ? null : color.name)} style={{ backgroundColor: color.hex }} className={cn("h-6 w-6 rounded-full", (popoverBlock.color === color.name || (color.name === "blue" && !popoverBlock.color)) && "ring-2 ring-white ring-offset-2 ring-offset-slate-900")} />)}
                        </div>
                    </div>
                    <div className="mt-3 flex items-center justify-between gap-2">
                        <button type="button" onClick={()=>{setEditingEvent({id:popoverItem.key,title:popoverItem.title,startMs:Date.parse(popoverBlock.start_at),endMs:Date.parse(popoverBlock.end_at),recurring:popoverItem.isRecurring});setBlockPopover(null);}} className="flex items-center gap-1 text-xs text-slate-300 hover:text-white"><Pencil size={13}/> Edit</button>
                        {popoverItem.task ? (
                            <Link href={`/tasks/${popoverItem.key}`} className="flex items-center gap-1 text-xs text-slate-300 hover:text-white">
                                <ExternalLink className="h-3.5 w-3.5" /> Open event
                            </Link>
                        ) : (
                            <span className="text-xs text-slate-500">Upcoming repeat</span>
                        )}
                        <button
                            type="button"
                            onClick={() => {
                                if(popoverItem.isRecurring){setEditingEvent({id:popoverItem.key,title:popoverItem.title,startMs:Date.parse(popoverBlock.start_at),endMs:Date.parse(popoverBlock.end_at),recurring:true,cancel:true});setBlockPopover(null);}
                                else void handleDeleteBlock(popoverBlock.id);
                            }}
                            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-red-300 hover:bg-red-500/10 hover:text-red-200"
                        >
                            <Trash2 className="h-3.5 w-3.5" /> Delete
                        </button>
                    </div>
                </div>
            )}

            <Dialog open={Boolean(postpone)} onOpenChange={(open) => { if (!open && !postponing) setPostpone(null); }}>
                <DialogContent
                    showCloseButton={!postponing}
                    className="bg-slate-900 border-slate-800 text-slate-200 [&>[data-slot='dialog-close']]:text-slate-300 [&>[data-slot='dialog-close']]:opacity-100 [&>[data-slot='dialog-close']]:hover:text-white"
                >
                    {postpone && (
                        <>
                            <DialogHeader>
                                <DialogTitle className="text-white">Postpone deadline?</DialogTitle>
                                <DialogDescription className="text-slate-400">
                                    You can only postpone an event once. After this, its deadline is locked.
                                </DialogDescription>
                            </DialogHeader>
                            <div className="space-y-2">
                                <p className="truncate text-base font-medium text-white">{postpone.item.title}</p>
                                <div className="flex items-center gap-2 font-mono text-sm">
                                    <span className="text-slate-400 line-through">{format(postpone.item.deadlineMs, "EEE dd/MM HH:mm")}</span>
                                    <span className="text-slate-500">→</span>
                                    <span className="text-amber-300">{format(postpone.newDeadlineMs, "EEE dd/MM HH:mm")}</span>
                                </div>
                                {postpone.blocksRemoved > 0 && (
                                    <p className="text-xs text-red-300">
                                        {postpone.blocksRemoved} block{postpone.blocksRemoved === 1 ? "" : "s"} after the new deadline will be removed.
                                    </p>
                                )}
                            </div>
                            <DialogFooter>
                                <Button
                                    type="button"
                                    variant="outline"
                                    onClick={() => setPostpone(null)}
                                    disabled={postponing}
                                    className="h-9 bg-slate-800/80 border-slate-600 text-slate-100 hover:bg-slate-700/80 disabled:opacity-100 disabled:border-slate-800 disabled:bg-slate-900/50 disabled:text-slate-500"
                                >
                                    Cancel
                                </Button>
                                <Button
                                    type="button"
                                    onClick={() => void confirmPostpone()}
                                    disabled={postponing}
                                    className="h-9 bg-amber-600/20 hover:bg-amber-600/30 border border-amber-500/40 text-amber-300 disabled:opacity-100 disabled:border-slate-800 disabled:bg-slate-900/50 disabled:text-slate-500"
                                >
                                    {postponing ? "Postponing..." : "Postpone"}
                                </Button>
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </div>
    );
}
