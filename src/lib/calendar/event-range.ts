/** Calendar-first interpretation of records stored in the legacy tasks table. */
export interface EventRangeSource {
    deadline: string;
    event_start_at?: string | null;
    event_end_at?: string | null;
    start_at?: string | null;
    google_event_start_at?: string | null;
    google_event_end_at?: string | null;
    is_strict?: boolean | null;
}

export interface CalendarEventRange {
    startMs: number;
    endMs: number;
    inferred: boolean;
}

export function calendarEventRange(record: EventRangeSource): CalendarEventRange | null {
    const canonicalStart = record.event_start_at ? Date.parse(record.event_start_at) : NaN;
    const canonicalEnd = record.event_end_at ? Date.parse(record.event_end_at) : NaN;
    if (Number.isFinite(canonicalStart) && Number.isFinite(canonicalEnd) && canonicalEnd > canonicalStart) {
        return { startMs: canonicalStart, endMs: canonicalEnd, inferred: false };
    }
    const deadlineMs = Date.parse(record.deadline);
    if (!Number.isFinite(deadlineMs)) return null;
    const explicitStart = record.is_strict
        ? record.start_at ?? record.google_event_start_at
        : record.google_event_start_at ?? record.start_at;
    const startMs = explicitStart ? Date.parse(explicitStart) : NaN;
    const endMs = record.google_event_end_at ? Date.parse(record.google_event_end_at) : deadlineMs;
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        return { startMs, endMs, inferred: false };
    }
    // A deadline-only record occupies its deadline minute, including 23:59–00:00.
    const minuteStart = Math.floor(deadlineMs / 60_000) * 60_000;
    return { startMs: minuteStart, endMs: minuteStart + 60_000, inferred: true };
}

export function validateEventRange(startMs: number, endMs: number): string | null {
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "Invalid event time.";
    if (startMs % 60_000 || endMs % 60_000) return "Event times must align to whole minutes.";
    if (endMs - startMs < 60_000) return "An event must last at least one minute.";
    return null;
}
