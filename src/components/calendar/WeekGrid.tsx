"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import Link from "next/link";
import { format } from "date-fns";
import { ExternalLink, Lock, Repeat } from "lucide-react";

import { cn } from "@/lib/utils";
import {
    SLOT_MINUTES,
    SLOT_MS,
    SLOTS_PER_DAY,
    addLocalDays,
    dateAtSlot,
    groupDeadlinePins,
    layoutOverlaps,
    localDayKey,
    minutesIntoDay,
    startOfLocalDay,
    type DeadlinePinGroup,
} from "@/lib/calendar/grid";
import { validatePostponeTarget } from "@/lib/calendar/pins";
import type { CalendarBlock } from "@/lib/calendar/types";
import { blockItemKey, splitIntoDaySegments, type CalendarItem, type WeekModel } from "./model";
import { blockFillColor, blockHasDarkFill, statusDotClass, statusFillColor } from "./tints";

const DEFAULT_HOUR_PX = 96;
const GUTTER_PX = 88;
const DRAG_THRESHOLD_PX = 3;
const AUTO_SCROLL_EDGE_PX = 40;
const AUTO_SCROLL_STEP_PX = 14;

export interface SlotSelection {
    dayIndex: number;
    startSlot: number;
    endSlot: number;
}

type Drag =
    | { kind: "create"; dayIndex: number; anchorSlot: number; currentSlot: number; startX: number; moved: boolean }
    | {
        kind: "move";
        blockId: string;
        origStartMs: number;
        origEndMs: number;
        startX: number;
        startY: number;
        startDay: number;
        startSlotFloat: number;
        deltaDays: number;
        deltaSlots: number;
        deadlineMs: number;
        moved: boolean;
        draggable: boolean;
    }
    | { kind: "resize"; blockId: string; origStartMs: number; origEndMs: number; startSlotFloat: number; deltaSlots: number; maxEndMs: number }
    | { kind: "pin"; itemKey: string; origDeadlineMs: number; startX: number; startY: number; dayIndex: number; slot: number; moved: boolean };

interface PinPopoverState {
    groupKey: string;
    rect: DOMRect;
}

interface WeekGridProps {
    dayCount?: number;
    weekStart: Date;
    now: Date;
    model: WeekModel;
    hoveredKey: string | null;
    onHoverKey: (key: string | null) => void;
    selectedBlockId: string | null;
    pendingSelection: SlotSelection | null;
    onCreateSelection: (selection: SlotSelection, anchor: DOMRect) => void;
    onBlockCommit: (blockId: string, startMs: number, endMs: number) => void;
    onBlockClick: (blockId: string, anchor: DOMRect) => void;
    onPinDrop: (itemKey: string, newDeadlineMs: number) => void;
    onDragActiveChange: (active: boolean) => void;
    onInvalidDrop: (message: string) => void;
}

function shiftMs(ms: number, days: number, slots: number): number {
    const date = new Date(ms);
    date.setDate(date.getDate() + days);
    return date.getTime() + slots * SLOT_MS;
}

function floorToSlot(ms: number): number {
    return ms - (((ms % SLOT_MS) + SLOT_MS) % SLOT_MS);
}

function isSameLocalDay(aMs: number, bMs: number): boolean {
    return localDayKey(new Date(aMs)) === localDayKey(new Date(bMs));
}

function pinTargetMs(current: Extract<Drag, { kind: "pin" }>, weekStart: Date): number {
    const offsetWithinSlot = current.origDeadlineMs - floorToSlot(current.origDeadlineMs);
    const day = addLocalDays(startOfLocalDay(weekStart), current.dayIndex);
    return dateAtSlot(day, current.slot).getTime() + offsetWithinSlot;
}

function formatRange(startMs: number, endMs: number): string {
    return `${format(startMs, "HH:mm")}–${format(endMs, "HH:mm")}`;
}

export function WeekGrid({
    dayCount = 7,
    weekStart,
    now,
    model,
    hoveredKey,
    onHoverKey,
    selectedBlockId,
    pendingSelection,
    onCreateSelection,
    onBlockCommit,
    onBlockClick,
    onPinDrop,
    onDragActiveChange,
    onInvalidDrop,
}: WeekGridProps) {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const [hourWidth, setHourWidth] = useState<number | null>(null);
    const HOUR_PX = hourWidth ?? DEFAULT_HOUR_PX;
    const SLOT_PX = HOUR_PX / (60 / SLOT_MINUTES);
    const GRID_WIDTH = HOUR_PX * 24;
    const pinX = (anchorIso: string) => (minutesIntoDay(new Date(anchorIso)) / 60) * HOUR_PX;
    const slotSelectionRange = (selection: SlotSelection) => ({ top: selection.startSlot * SLOT_PX, height: (selection.endSlot - selection.startSlot) * SLOT_PX });
    const rowsRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<Drag | null>(null);
    const [drag, setDrag] = useState<Drag | null>(null);
    const [pinPopover, setPinPopover] = useState<PinPopoverState | null>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const suppressPinClickRef = useRef(false);
    const latestRef = useRef({ onCreateSelection, onBlockCommit, onBlockClick, onPinDrop, onDragActiveChange, onInvalidDrop, weekStart });
    useLayoutEffect(() => {
        latestRef.current = { onCreateSelection, onBlockCommit, onBlockClick, onPinDrop, onDragActiveChange, onInvalidDrop, weekStart };
    });

    const days = useMemo(
        () => Array.from({ length: dayCount }, (_, index) => addLocalDays(startOfLocalDay(weekStart), index)),
        [weekStart, dayCount]
    );
    const todayKey = localDayKey(now);

    const initialScrollHourRef = useRef(now.getHours());
    const previousHourWidthRef = useRef<number | null>(null);
    useLayoutEffect(() => {
        const scroller = scrollerRef.current;
        if (!scroller) return;
        const observer = new ResizeObserver(() => setHourWidth(Math.max(1, (scroller.clientHeight - 64) / 8)));
        observer.observe(scroller);
        return () => observer.disconnect();
    }, []);

    useLayoutEffect(() => {
        const scroller = scrollerRef.current;
        if (!scroller || hourWidth === null) return;
        const previous = previousHourWidthRef.current;
        const visibleHour = previous === null ? initialScrollHourRef.current : scroller.scrollTop / previous;
        scroller.scrollTop = visibleHour * HOUR_PX;
        previousHourWidthRef.current = HOUR_PX;
    }, [HOUR_PX, hourWidth]);

    const getCell = useCallback((clientX: number, clientY: number) => {
        const rect = rowsRef.current?.getBoundingClientRect();
        if (!rect) return { dayIndex: 0, slotFloat: 0 };
        const columnWidth = rect.width / dayCount;
        const dayIndex = Math.max(0, Math.min(dayCount - 1, Math.floor((clientX - rect.left) / columnWidth)));
        const slotFloat = Math.max(0, Math.min(SLOTS_PER_DAY - 0.001, (clientY - rect.top) / SLOT_PX));
        return { dayIndex, slotFloat };
    }, [dayCount, SLOT_PX]);

    const autoScroll = useCallback((clientY: number) => {
        const scroller = scrollerRef.current;
        if (!scroller) return;
        const rect = scroller.getBoundingClientRect();
        if (clientY < rect.top + 64 + AUTO_SCROLL_EDGE_PX) scroller.scrollTop -= AUTO_SCROLL_STEP_PX;
        else if (clientY > rect.bottom - AUTO_SCROLL_EDGE_PX) scroller.scrollTop += AUTO_SCROLL_STEP_PX;
    }, []);

    const updateDrag = useCallback((next: Drag | null) => {
        dragRef.current = next;
        setDrag(next);
    }, []);

    const dragLabelRef = useRef<HTMLDivElement | null>(null);
    const dragPointerRef = useRef("translate(-9999px, -9999px)");
    const handleMove = useCallback((event: PointerEvent) => {
        const current = dragRef.current;
        if (!current) return;
        dragPointerRef.current = `translate(${event.clientX + 14}px, ${event.clientY + 16}px)`;
        if (dragLabelRef.current) dragLabelRef.current.style.transform = dragPointerRef.current;
        autoScroll(event.clientY);
        const cell = getCell(event.clientX, event.clientY);

        if (current.kind === "create") {
            const currentSlot = Math.floor(cell.slotFloat);
            const moved = current.moved || Math.abs(event.clientY - current.startX) > DRAG_THRESHOLD_PX;
            if (currentSlot !== current.currentSlot || moved !== current.moved) updateDrag({ ...current, currentSlot, moved });
            return;
        }
        if (current.kind === "move") {
            const moved = current.moved
                || Math.abs(event.clientX - current.startX) > DRAG_THRESHOLD_PX
                || Math.abs(event.clientY - current.startY) > DRAG_THRESHOLD_PX;
            if (!current.draggable) {
                if (moved !== current.moved) updateDrag({ ...current, moved });
                return;
            }
            const deltaSlots = Math.round(cell.slotFloat - current.startSlotFloat);
            const deltaDays = cell.dayIndex - current.startDay;
            if (moved !== current.moved || deltaSlots !== current.deltaSlots || deltaDays !== current.deltaDays) {
                updateDrag({ ...current, moved, deltaSlots, deltaDays });
            }
            return;
        }
        if (current.kind === "resize") {
            const deltaSlots = Math.round(cell.slotFloat - current.startSlotFloat);
            if (deltaSlots !== current.deltaSlots) updateDrag({ ...current, deltaSlots });
            return;
        }
        if (current.kind === "pin") {
            const moved = current.moved
                || Math.abs(event.clientX - current.startX) > DRAG_THRESHOLD_PX
                || Math.abs(event.clientY - current.startY) > DRAG_THRESHOLD_PX;
            const slot = Math.min(SLOTS_PER_DAY - 1, Math.floor(cell.slotFloat));
            if (moved && !current.moved) setPinPopover(null);
            if (moved !== current.moved || slot !== current.slot || cell.dayIndex !== current.dayIndex) {
                updateDrag({ ...current, moved, slot, dayIndex: cell.dayIndex });
            }
        }
    }, [autoScroll, getCell, updateDrag]);

    const handleUpRef = useRef<(event: PointerEvent) => void>(() => undefined);
    const detachListeners = useCallback(() => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleUpRef.current);
        window.removeEventListener("pointercancel", handleUpRef.current);
    }, [handleMove]);

    const handleUp = useCallback((event: PointerEvent) => {
        const current = dragRef.current;
        const { onCreateSelection, onBlockCommit, onBlockClick, onPinDrop, onDragActiveChange, onInvalidDrop } = latestRef.current;
        detachListeners();
        updateDrag(null);
        onDragActiveChange(false);
        if (!current || event.type === "pointercancel") return;

        if (current.kind === "create") {
            if (!current.moved) return;
            const startSlot = Math.min(current.anchorSlot, current.currentSlot);
            const endSlot = Math.max(current.anchorSlot, current.currentSlot) + 1;
            const rows = rowsRef.current?.getBoundingClientRect();
            if (!rows) return;
            const columnWidth = rows.width / dayCount;
            const anchor = new DOMRect(rows.left + current.dayIndex * columnWidth, rows.top + startSlot * SLOT_PX, columnWidth, (endSlot - startSlot) * SLOT_PX);
            onCreateSelection({ dayIndex: current.dayIndex, startSlot, endSlot }, anchor);
            return;
        }
        if (current.kind === "move") {
            if (!current.moved) {
                const element = document.querySelector(`[data-block-id="${current.blockId}"]`);
                onBlockClick(current.blockId, element?.getBoundingClientRect() ?? new DOMRect(event.clientX, event.clientY, 0, 0));
                return;
            }
            if (!current.draggable) return;
            const startMs = shiftMs(current.origStartMs, current.deltaDays, current.deltaSlots);
            const endMs = shiftMs(current.origEndMs, current.deltaDays, current.deltaSlots);
            if (startMs === current.origStartMs) return;
            if (endMs > current.deadlineMs) {
                onInvalidDrop("A block cannot end after the task deadline.");
                return;
            }
            if (!isSameLocalDay(startMs, endMs - 1)) {
                onInvalidDrop("Blocks can't cross midnight.");
                return;
            }
            onBlockCommit(current.blockId, startMs, endMs);
            return;
        }
        if (current.kind === "resize") {
            const endMs = Math.min(current.maxEndMs, Math.max(current.origStartMs + 60_000, current.origEndMs + current.deltaSlots * SLOT_MS));
            if (endMs !== current.origEndMs) onBlockCommit(current.blockId, current.origStartMs, endMs);
            return;
        }
        if (current.kind === "pin") {
            if (!current.moved) return;
            suppressPinClickRef.current = true;
            const targetMs = pinTargetMs(current, latestRef.current.weekStart);
            if (targetMs === current.origDeadlineMs) return;
            onPinDrop(current.itemKey, targetMs);
        }
    }, [detachListeners, updateDrag, dayCount, SLOT_PX]);
    useLayoutEffect(() => {
        handleUpRef.current = handleUp;
    }, [handleUp]);

    const beginDrag = useCallback((initial: Drag, event: ReactPointerEvent) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        if (initial.kind !== "pin") setPinPopover(null);
        detachListeners();
        updateDrag(initial);
        latestRef.current.onDragActiveChange(true);
        window.addEventListener("pointermove", handleMove);
        window.addEventListener("pointerup", handleUpRef.current);
        window.addEventListener("pointercancel", handleUpRef.current);
    }, [detachListeners, handleMove, updateDrag]);

    useEffect(() => () => detachListeners(), [detachListeners]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            if (dragRef.current) {
                detachListeners();
                updateDrag(null);
                latestRef.current.onDragActiveChange(false);
            }
            setPinPopover(null);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [detachListeners, updateDrag]);

    useEffect(() => {
        if (!pinPopover) return;
        const onDown = (event: PointerEvent) => {
            if (popoverRef.current?.contains(event.target as Node)) return;
            if ((event.target as HTMLElement | null)?.closest?.("[data-pin-chip]")) return;
            setPinPopover(null);
        };
        window.addEventListener("pointerdown", onDown);
        return () => window.removeEventListener("pointerdown", onDown);
    }, [pinPopover]);

    const { blockSegmentsByDay, spanSegmentsByDay } = useMemo(() => {
        type Placed = { left: number; width: number; column: number; columns: number };
        type BlockEntry = { block: CalendarBlock; item: CalendarItem; segmentKey: string };
        type SpanEntry = { item: CalendarItem; key: string };
        const blocksOut: Array<Array<BlockEntry & Placed>> = Array.from({ length: 7 }, () => []);
        const spansOut: Array<Array<SpanEntry & Placed>> = Array.from({ length: 7 }, () => []);
        const raw: Array<Array<{ id: string; startMinutes: number; endMinutes: number; block?: BlockEntry; span?: SpanEntry }>> =
            Array.from({ length: 7 }, () => []);

        for (const block of model.blocks) {
            const item = model.itemsByKey.get(blockItemKey(block));
            if (!item) continue;
            splitIntoDaySegments(Date.parse(block.start_at), Date.parse(block.end_at), weekStart).forEach((segment, index) => {
                const segmentKey = `${block.id}:${index}`;
                raw[segment.dayIndex].push({ id: segmentKey, startMinutes: segment.startMinutes, endMinutes: segment.endMinutes, block: { block, item, segmentKey } });
            });
        }
        const scheduledKeys = new Set(model.blocks.map(blockItemKey));
        for (const item of model.weekItems) {
            if (!item.isEvent || item.spanStartMs === null || item.spanStartMs >= item.eventEndMs || scheduledKeys.has(item.key)) continue;
            splitIntoDaySegments(item.spanStartMs, item.eventEndMs, weekStart).forEach((segment, index) => {
                const key = `${item.key}:span:${index}`;
                raw[segment.dayIndex].push({ id: key, startMinutes: segment.startMinutes, endMinutes: segment.endMinutes, span: { item, key } });
            });
        }

        raw.forEach((entries, dayIndex) => {
            const layout = layoutOverlaps(entries.map((entry) => ({ id: entry.id, startMs: entry.startMinutes, endMs: entry.endMinutes })));
            for (const entry of entries) {
                const slot = layout.get(entry.id) ?? { column: 0, columns: 1 };
                const placed: Placed = {
                    left: (entry.startMinutes / 60) * HOUR_PX,
                    width: Math.max(2, ((entry.endMinutes - entry.startMinutes) / 60) * HOUR_PX),
                    column: slot.column,
                    columns: slot.columns,
                };
                if (entry.block) blocksOut[dayIndex].push({ ...entry.block, ...placed });
                if (entry.span) spansOut[dayIndex].push({ ...entry.span, ...placed });
            }
        });
        return { blockSegmentsByDay: blocksOut, spanSegmentsByDay: spansOut };
    }, [model.blocks, model.itemsByKey, model.weekItems, weekStart, HOUR_PX]);

    const pinGroups = useMemo(() => {
        const groups = groupDeadlinePins(model.weekItems.filter((item) => !item.isEvent).map((item) => ({ id: item.key, deadlineIso: item.deadlineIso })));
        return groups.map((group) => ({
            group,
            items: group.items.map((entry) => model.itemsByKey.get(entry.id)).filter((item): item is CalendarItem => Boolean(item)),
        }));
    }, [model.itemsByKey, model.weekItems]);

    const pinGroupsByDay = useMemo(() => {
        const byDay = new Map<string, typeof pinGroups>();
        for (const entry of pinGroups) {
            const list = byDay.get(entry.group.dayKey) || [];
            list.push(entry);
            byDay.set(entry.group.dayKey, list);
        }
        return byDay;
    }, [pinGroups]);

    const movePreview = useMemo(() => {
        if (!drag || drag.kind !== "move" || !drag.moved || !drag.draggable) return null;
        const startMs = shiftMs(drag.origStartMs, drag.deltaDays, drag.deltaSlots);
        const endMs = shiftMs(drag.origEndMs, drag.deltaDays, drag.deltaSlots);
        const valid = endMs <= drag.deadlineMs && isSameLocalDay(startMs, endMs - 1);
        return { blockId: drag.blockId, startMs, endMs, valid };
    }, [drag]);

    const resizePreview = useMemo(() => {
        if (!drag || drag.kind !== "resize") return null;
        const endMs = Math.min(drag.maxEndMs, Math.max(drag.origStartMs + 60_000, drag.origEndMs + drag.deltaSlots * SLOT_MS));
        return { blockId: drag.blockId, startMs: drag.origStartMs, endMs, atLimit: endMs === drag.maxEndMs && drag.deltaSlots > 0 };
    }, [drag]);

    const pinPreview = useMemo(() => {
        if (!drag || drag.kind !== "pin" || !drag.moved) return null;
        const item = model.itemsByKey.get(drag.itemKey);
        const targetMs = pinTargetMs(drag, weekStart);
        const error = item?.task ? validatePostponeTarget(item.task, targetMs, now) : "Locked";
        return { item, targetMs, error: error === "Deadline unchanged." ? null : error };
    }, [drag, model.itemsByKey, now, weekStart]);

    const createPreview: SlotSelection | null = drag?.kind === "create" && drag.moved
        ? {
            dayIndex: drag.dayIndex,
            startSlot: Math.min(drag.anchorSlot, drag.currentSlot),
            endSlot: Math.max(drag.anchorSlot, drag.currentSlot) + 1,
        }
        : pendingSelection;

    const selectionMinutes = createPreview ? (createPreview.endSlot - createPreview.startSlot) * SLOT_MINUTES : 0;
    const selectionDuration = selectionMinutes >= 60
        ? `${Math.floor(selectionMinutes / 60)}h${selectionMinutes % 60 ? ` ${selectionMinutes % 60}m` : ""} · ${selectionMinutes} min`
        : `${selectionMinutes} min`;

    const dragLabel: { text: string; error: boolean } | null = (() => {

        if (movePreview) {
            if (movePreview.valid) return { text: `${format(movePreview.startMs, "EEE")} ${formatRange(movePreview.startMs, movePreview.endMs)}`, error: false };
            const afterDeadline = drag?.kind === "move" && movePreview.endMs > drag.deadlineMs;
            return { text: afterDeadline ? "After deadline" : "Can't cross midnight", error: true };
        }
        if (resizePreview) {
            return { text: `${formatRange(resizePreview.startMs, resizePreview.endMs)}${resizePreview.atLimit ? " · deadline" : ""}`, error: resizePreview.atLimit };
        }
        return null;
    })();

    const onRowPointerDown = (dayIndex: number) => (event: ReactPointerEvent<HTMLDivElement>) => {
        const cell = getCell(event.clientX, event.clientY);
        const slot = Math.floor(cell.slotFloat);
        beginDrag({ kind: "create", dayIndex, anchorSlot: slot, currentSlot: slot, startX: event.clientY, moved: false }, event);
    };

    const onBlockPointerDown = (block: CalendarBlock, item: CalendarItem) => (event: ReactPointerEvent<HTMLDivElement>) => {
        beginDrag({
            kind: "move",
            blockId: block.id,
            origStartMs: Date.parse(block.start_at),
            origEndMs: Date.parse(block.end_at),
            startX: event.clientX,
            startY: event.clientY,
            startDay: getCell(event.clientX, event.clientY).dayIndex,
            startSlotFloat: getCell(event.clientX, event.clientY).slotFloat,
            deltaDays: 0,
            deltaSlots: 0,
            deadlineMs: Math.max(item.deadlineMs, item.eventEndMs),
            moved: false,
            draggable: item.open && item.canHaveBlocks,
        }, event);
    };

    const onResizePointerDown = (block: CalendarBlock, item: CalendarItem) => (event: ReactPointerEvent<HTMLDivElement>) => {
        const startMs = Date.parse(block.start_at);
        const nextMidnight = addLocalDays(startOfLocalDay(new Date(startMs)), 1).getTime();
        beginDrag({
            kind: "resize",
            blockId: block.id,
            origStartMs: startMs,
            origEndMs: Date.parse(block.end_at),
            startSlotFloat: getCell(event.clientX, event.clientY).slotFloat,
            deltaSlots: 0,
            maxEndMs: Math.max(Date.parse(block.end_at), Math.min(nextMidnight, Math.max(item.deadlineMs, item.eventEndMs))),
        }, event);
    };

    const startPinDrag = (item: CalendarItem, event: ReactPointerEvent) => {
        const cell = getCell(event.clientX, event.clientY);
        beginDrag({
            kind: "pin",
            itemKey: item.key,
            origDeadlineMs: item.deadlineMs,
            startX: event.clientX,
            startY: event.clientY,
            dayIndex: cell.dayIndex,
            slot: Math.floor(cell.slotFloat),
            moved: false,
        }, event);
    };

    const onPinChipPointerDown = (group: DeadlinePinGroup<{ id: string; deadlineIso: string }>, items: CalendarItem[]) =>
        (event: ReactPointerEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            suppressPinClickRef.current = false;
            if (items.length === 1 && items[0].lockReason === null) {
                startPinDrag(items[0], event);
            }
        };

    const togglePinPopover = (groupKey: string, element: HTMLElement) => {
        if (suppressPinClickRef.current) {
            suppressPinClickRef.current = false;
            return;
        }
        openPinPopover(groupKey, element);
    };

    const popoverCloseTimerRef = useRef<number | null>(null);
    const cancelPopoverClose = () => {
        if (popoverCloseTimerRef.current !== null) window.clearTimeout(popoverCloseTimerRef.current);
        popoverCloseTimerRef.current = null;
    };
    const schedulePopoverClose = () => {
        cancelPopoverClose();
        popoverCloseTimerRef.current = window.setTimeout(() => setPinPopover(null), 150);
    };
    const openPinPopover = (groupKey: string, element: HTMLElement) => {
        cancelPopoverClose();
        if (dragRef.current) return;
        setPinPopover((current) => current?.groupKey === groupKey ? current : { groupKey, rect: element.getBoundingClientRect() });
    };

    const popoverGroup = pinPopover ? pinGroups.find((entry) => entry.group.key === pinPopover.groupKey) : null;

    return (
        <div className="relative min-h-0 flex-1 overflow-hidden border-t border-slate-800 bg-slate-950">
            <div
                ref={scrollerRef}
                className={cn(
                    "calendar-scrollbar relative h-full overflow-auto overscroll-contain",
                    drag && "select-none"
                )}
            >
                <div style={{ minWidth: GUTTER_PX + dayCount * 90, minHeight: GRID_WIDTH + 64 }}>
                    <div className="sticky top-0 z-40 flex h-16 border-b border-slate-800 bg-slate-950">
                        <div className="shrink-0 border-r border-slate-800" style={{ width: GUTTER_PX }} />
                        <div className="grid flex-1" style={{ gridTemplateColumns: `repeat(${dayCount}, minmax(0, 1fr))` }}>{days.map((day) => { const isToday = localDayKey(day) === todayKey; return <div key={day.toISOString()} className="flex items-center justify-center gap-2 border-r border-slate-800"><span className={cn("text-xs uppercase", isToday ? "text-blue-300" : "text-slate-400")}>{format(day, "EEE")}</span><span className={cn("flex h-9 w-9 items-center justify-center rounded-full text-xl", isToday ? "bg-blue-400 text-slate-950" : "text-slate-200")}>{format(day, "d")}</span></div>; })}</div>
                    </div>
                    <div className="flex">
                        <div className="relative shrink-0 border-r border-slate-800" style={{ width: GUTTER_PX, height: GRID_WIDTH }}>{Array.from({ length: 24 }, (_, hour) => <span key={hour} className="absolute right-3 text-[11px] leading-none tabular-nums text-slate-400" style={{ top: hour * HOUR_PX + 3 }}>{String(hour).padStart(2, "0")}:00</span>)}</div>
                        <div ref={rowsRef} className="relative grid flex-1" style={{ height: GRID_WIDTH, gridTemplateColumns: `repeat(${dayCount}, minmax(0, 1fr))` }}>
                            {days.map((day, dayIndex) => {
                                const dayKey = localDayKey(day);
                                const isToday = dayKey === todayKey;
                                const dayPins = pinGroupsByDay.get(dayKey) || [];
                                const laneTop = (column: number, columns: number) => `calc(${(column * 100) / columns}% + 2px)`;
                                return (
                                    <div
                                        key={dayKey}
                                        className={cn(
                                            "relative min-w-0 border-r border-slate-800 transition-colors hover:bg-slate-900/40",
                                            isToday && "bg-slate-900/30",
                                            drag?.kind === "create" ? "cursor-ns-resize" : "cursor-cell"
                                        )}
                                        style={{ backgroundImage: "linear-gradient(to bottom, rgba(51,65,85,0.55) 1px, transparent 1px)", backgroundSize: `100% ${HOUR_PX}px` }}
                                        onPointerDown={onRowPointerDown(dayIndex)}
                                    >
                                        {spanSegmentsByDay[dayIndex].map(({ item, key, left, width, column, columns }) => {
                                            const narrow = width < 60;
                                            const body = (
                                                <>
                                                    <div className={cn("flex items-center gap-1 truncate text-xs text-slate-300", narrow && "absolute left-0 bottom-full z-30 max-w-40 rounded bg-slate-900 px-2 py-1")}>
                                                        {item.isStrict && <Lock className="h-3 w-3 shrink-0 text-slate-400" />}
                                                        {item.isRecurring && <Repeat className="h-3 w-3 shrink-0 text-slate-500" />}
                                                        <span className="truncate">{item.title}</span>
                                                    </div>
                                                    {width >= SLOT_PX * 3 && columns <= 2 && item.spanStartMs !== null && (
                                                        <div className="truncate font-mono text-[10px] text-slate-600">{formatRange(item.spanStartMs, item.eventEndMs)}</div>
                                                    )}
                                                </>
                                            );
                                            const spanStyle = {
                                                top: left, height: width, left: laneTop(column, columns), width: `calc(${100 / columns}% - 4px)`,
                                            };
                                            const className = cn(
                                                "absolute z-0 rounded-md border border-blue-400/30 bg-blue-500/15 px-2 py-1",
                                                !narrow && "overflow-hidden",
                                                !item.open && "opacity-10"
                                            );
                                            return item.task ? (
                                                <Link
                                                    key={key}
                                                    href={`/tasks/${item.key}`}
                                                    className={className}
                                                    style={spanStyle}
                                                    title={`${item.title} · ${formatRange(item.spanStartMs!, item.eventEndMs)} · ${item.isStrict ? "Strict task" : "Event"}`}
                                                    onPointerDown={(event) => event.stopPropagation()}
                                                >
                                                    {body}
                                                </Link>
                                            ) : (
                                                <div key={key} className={className} style={spanStyle} title={`${item.title} · ${formatRange(item.spanStartMs!, item.eventEndMs)}`} onPointerDown={(event) => event.stopPropagation()}>
                                                    {body}
                                                </div>
                                            );
                                        })}

                                        {blockSegmentsByDay[dayIndex].map(({ block, item, left, width, column, columns, segmentKey }) => {
                                            const isDragged = (movePreview?.blockId === block.id) || (resizePreview?.blockId === block.id);
                                            const isLinked = hoveredKey === item.key;
                                            const draggable = item.open && item.canHaveBlocks;
                                            const displayEndMs = resizePreview?.blockId === block.id ? resizePreview.endMs : Date.parse(block.end_at);
                                            const displayWidth = resizePreview?.blockId === block.id
                                                ? Math.max(SLOT_PX, ((displayEndMs - Date.parse(block.start_at)) / 3_600_000) * HOUR_PX)
                                                : width;
                                            return (
                                                <div
                                                    key={segmentKey}
                                                    data-block-id={block.id}
                                                    role="button"
                                                    tabIndex={0}
                                                    aria-label={`${item.title}, ${formatRange(Date.parse(block.start_at), displayEndMs)}`}
                                                    title={`${item.title} · ${formatRange(Date.parse(block.start_at), displayEndMs)}`}
                                                    onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onBlockClick(block.id, event.currentTarget.getBoundingClientRect()); } }}
                                                    className={cn(
                                                        "group absolute z-10 overflow-hidden rounded-lg border border-slate-950/20 px-3 py-2 transition-[box-shadow,opacity,filter] hover:brightness-110",
                                                        blockHasDarkFill(block.color) ? "text-white" : "text-slate-950",
                                                        displayWidth >= 64 ? "px-3" : "px-0",
                                                        item.isRecurring && "border border-dashed border-slate-950/40",
                                                        !item.open && "opacity-10",
                                                        draggable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
                                                        movePreview?.blockId === block.id && "opacity-30",
                                                        (selectedBlockId === block.id) && "ring-2 ring-white",
                                                        isLinked && selectedBlockId !== block.id && "ring-1 ring-white/60",
                                                        resizePreview?.blockId === block.id && resizePreview.atLimit && "ring-2 ring-red-500"
                                                    )}
                                                    style={{
                                                        backgroundColor: blockFillColor(block.color),
                                                        top: left, height: displayWidth, left: laneTop(column, columns), width: `calc(${100 / columns}% - 4px)`,
                                                    }}
                                                    onPointerDown={onBlockPointerDown(block, item)}
                                                    onPointerEnter={() => onHoverKey(item.key)}
                                                    onPointerLeave={() => onHoverKey(null)}
                                                >
                                                    <div className="truncate text-xs font-medium leading-tight">{item.title}</div>
                                                    {displayWidth >= SLOT_PX * 3 && columns <= 2 && (
                                                        <div className="mt-1 truncate text-[11px] leading-tight opacity-75">
                                                            {formatRange(Date.parse(block.start_at), displayEndMs)}
                                                        </div>
                                                    )}
                                                    {draggable && !isDragged && (
                                                        <div
                                                            className="absolute inset-x-0 bottom-0 flex h-2 cursor-ns-resize justify-center opacity-0 group-hover:opacity-100"
                                                            onPointerDown={onResizePointerDown(block, item)}
                                                        >
                                                            <div className="h-0.5 w-6 rounded-full bg-slate-950/50" />
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}

                                        {movePreview && (() => {
                                            const block = model.blocks.find((entry) => entry.id === movePreview.blockId);
                                            const item = block ? model.itemsByKey.get(blockItemKey(block)) : null;
                                            if (!block || !item) return null;
                                            const segment = splitIntoDaySegments(movePreview.startMs, movePreview.endMs, weekStart).find((entry) => entry.dayIndex === dayIndex);
                                            if (!segment) return null;
                                            const previewLeft = (segment.startMinutes / 60) * HOUR_PX;
                                            const previewWidth = Math.max(SLOT_PX, ((segment.endMinutes - segment.startMinutes) / 60) * HOUR_PX);
                                            return (
                                                <div
                                                    className={cn(
                                                        "pointer-events-none absolute inset-x-1 z-30 overflow-hidden rounded-md px-2 py-1 shadow-lg shadow-black/60",
                                                        movePreview.valid ? (blockHasDarkFill(block.color) ? "text-white" : "text-slate-950") : "text-white ring-2 ring-red-400"
                                                    )}
                                                    style={{
                                                        backgroundColor: movePreview.valid ? blockFillColor(block.color) : "#7f1d1d",
                                                        top: previewLeft, height: previewWidth,
                                                    }}
                                                >
                                                    <div className="truncate text-xs font-medium leading-tight">{item.title}</div>
                                                    <div className={cn("mt-0.5 truncate font-mono text-[10px] leading-tight", movePreview.valid ? "opacity-75" : "text-red-200")}>
                                                        {movePreview.valid ? formatRange(movePreview.startMs, movePreview.endMs) : "After deadline"}
                                                    </div>
                                                </div>
                                            );
                                        })()}

                                        {createPreview && createPreview.dayIndex === dayIndex && (
                                            <div
                                                className="pointer-events-none absolute inset-x-1 z-30 overflow-hidden rounded-md border border-slate-950/20 px-2 py-1"
                                                style={{ ...slotSelectionRange(createPreview), backgroundColor: blockFillColor(null) }}
                                            >
                                                <div className={cn("w-max max-w-none rounded text-[11px] tabular-nums leading-tight", selectionMinutes < 90 && "px-1.5 py-1")} style={selectionMinutes < 90 ? { backgroundColor: blockFillColor(null) } : undefined}>
                                                    <div className="font-medium text-white">
                                                        {formatRange(dateAtSlot(day, createPreview.startSlot).getTime(), dateAtSlot(day, createPreview.endSlot).getTime())}
                                                    </div>
                                                    <div className="mt-1 text-[12px] font-semibold text-white" role="status" aria-live="polite" aria-atomic="true">
                                                        {selectionDuration}
                                                    </div>
                                                </div>
                                            </div>
                                        )}

                                        {dayPins.map(({ group, items }) => {
                                            if (items.length === 0) return null;
                                            const left = pinX(group.anchorIso);
                                            const single = items.length === 1 ? items[0] : null;
                                            const allClosed = items.every((item) => !item.open);
                                            const allRecurring = items.every((item) => item.isRecurring);
                                            const isLinked = items.some((item) => item.key === hoveredKey);
                                            const isDraggingThis = drag?.kind === "pin" && drag.moved && items.some((item) => item.key === drag.itemKey);
                                            return (
                                                <div
                                                    key={group.key}
                                                    className={cn("pointer-events-none absolute inset-x-0 z-20", allClosed && "opacity-30", isDraggingThis && "opacity-30")}
                                                    style={{ top: left }}
                                                >
                                                    <button
                                                        type="button"
                                                        data-pin-chip
                                                        className={cn(
                                                            "pointer-events-auto absolute bottom-1 flex max-w-40 items-center gap-1.5 rounded py-0.5 text-[11px] leading-tight transition-colors hover:text-white",
                                                            single ? "bg-slate-900 px-1.5" : "px-0.5",
                                                            allRecurring ? "text-slate-500" : "text-slate-300",
                                                            single && single.lockReason === null ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
                                                            isLinked && "text-white"
                                                        )}
                                                        title={single ? `${single.title} — due ${format(single.deadlineMs, "HH:mm")}${single.lockReason ? ` (${single.lockReason})` : " · drag to postpone"}` : `${items.length} tasks`}
                                                        onPointerDown={onPinChipPointerDown(group, items)}
                                                        onClick={(event) => togglePinPopover(group.key, event.currentTarget)}
                                                        onPointerEnter={(event) => {
                                                            if (single) onHoverKey(single.key);
                                                            openPinPopover(group.key, event.currentTarget);
                                                        }}
                                                        onPointerLeave={() => {
                                                            if (single) onHoverKey(null);
                                                            schedulePopoverClose();
                                                        }}
                                                    >
                                                        {single ? (
                                                            <>
                                                                <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusDotClass(single.status))} />
                                                                {single.isRecurring && <Repeat className="h-2.5 w-2.5 shrink-0" />}
                                                                <span className="truncate">{single.title}</span>
                                                            </>
                                                        ) : (
                                                            <>
                                                                <span className="flex shrink-0 -space-x-1">
                                                                    {items.map((item) => (
                                                                        <span key={item.key} className={cn("h-2.5 w-2.5 rounded-full ring-1 ring-black/40 shadow-sm shadow-black/50", statusDotClass(item.status))} />
                                                                    ))}
                                                                </span>
                                                            </>
                                                        )}
                                                    </button>
                                                </div>
                                            );
                                        })}

                                        {pinPreview && drag?.kind === "pin" && drag.dayIndex === dayIndex && pinPreview.item && (
                                            <div
                                                className="pointer-events-none absolute inset-x-0 z-30"
                                                style={{ top: (minutesIntoDay(new Date(pinPreview.targetMs)) / 60) * HOUR_PX }}
                                            >
                                                <div
                                                    className={cn("absolute inset-x-0 h-px", pinPreview.error ? "bg-red-500" : "bg-white")}
                                                    style={pinPreview.error ? undefined : { boxShadow: "0 0 8px rgba(255, 255, 255, 0.7)" }}
                                                />
                                                <div
                                                    className={cn(
                                                        "absolute top-1 left-1 whitespace-nowrap rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] leading-tight",
                                                        pinPreview.error ? "text-red-300" : "text-white"
                                                    )}
                                                >
                                                    {pinPreview.error ?? `Postpone to ${format(pinPreview.targetMs, "EEE HH:mm")}`}
                                                </div>
                                            </div>
                                        )}

                                        {isToday && (
                                            <div
                                                className="pointer-events-none absolute inset-x-0 z-30"
                                                style={{ top: (minutesIntoDay(now) / 60) * HOUR_PX }}
                                            >
                                                <div className="absolute inset-x-0 h-px bg-red-500/90" style={{ boxShadow: "none" }} />
                                                <div className="absolute -left-[3px] -top-[3px] h-1.5 w-1.5 rounded-full bg-red-500" />
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                </div>
            </div>

            {dragLabel && (
                <div
                    ref={(element) => {
                        dragLabelRef.current = element;
                        if (element) element.style.transform = dragPointerRef.current;
                    }}
                    className={cn(
                        "pointer-events-none fixed left-0 top-0 z-[70] whitespace-nowrap rounded-md border px-2 py-1 font-mono text-xs shadow-lg shadow-black/60",
                        dragLabel.error ? "border-red-500/50 bg-red-950 text-red-200" : "border-slate-700 bg-slate-900 text-slate-100"
                    )}
                >
                    {dragLabel.text}
                </div>
            )}

            {pinPopover && popoverGroup && (
                <div
                    ref={popoverRef}
                    onPointerEnter={cancelPopoverClose}
                    onPointerLeave={schedulePopoverClose}
                    className="fixed z-[60] w-72 rounded-lg border border-slate-800 bg-slate-900 p-1.5 shadow-xl shadow-black/60"
                    style={{
                        top: Math.min(pinPopover.rect.bottom + 6, window.innerHeight - 260),
                        left: Math.max(8, Math.min(pinPopover.rect.right - 288, window.innerWidth - 296)),
                    }}
                >
                    <div className="px-2 pb-1 pt-0.5 font-mono text-[10px] uppercase tracking-wider text-slate-500">
                        Due {format(new Date(popoverGroup.group.anchorIso), "EEE dd/MM HH:mm")}
                    </div>
                    <div className="flex max-h-60 flex-col gap-1 overflow-y-auto">
                        {popoverGroup.items.map((item) => (
                            <div
                                key={item.key}
                                className={cn(
                                    "group flex items-center gap-2 rounded-md px-2 py-1.5 text-slate-950 hover:brightness-110",
                                    item.isRecurring && "border border-dashed border-slate-950/40",
                                    item.lockReason === null && "cursor-grab active:cursor-grabbing",
                                    !item.open && "opacity-40"
                                )}
                                style={{ backgroundColor: statusFillColor(item.status) }}
                                title={item.lockReason ?? "Drag to postpone"}
                                onPointerDown={(event) => {
                                    if (item.lockReason !== null || (event.target as HTMLElement).closest("a")) return;
                                    startPinDrag(item, event);
                                }}
                                onPointerEnter={() => onHoverKey(item.key)}
                                onPointerLeave={() => onHoverKey(null)}
                            >
                                <div className="min-w-0 flex-1">
                                    <div className="truncate text-sm font-medium">{item.title}</div>
                                    <div className="truncate font-mono text-[10px] text-slate-950/70">{format(item.deadlineMs, "HH:mm")}</div>
                                </div>
                                {item.task && (
                                    <Link href={`/tasks/${item.key}`} className="shrink-0 text-slate-950/60 hover:text-slate-950" aria-label={`Open ${item.title}`}>
                                        <ExternalLink className="h-3.5 w-3.5" />
                                    </Link>
                                )}
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
