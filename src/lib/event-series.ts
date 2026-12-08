import type { SupabaseClient } from "@supabase/supabase-js";
import type { RecurrenceFrequency } from "./types";

export interface EventRecurrence {
    frequency: RecurrenceFrequency;
    interval: number;
    timezone: string;
    days_of_week?: number[];
    until?: string;
    count?: number;
}
export type SeriesEditScope = "this" | "following" | "all";
export function validateEventRecurrence(repeat: EventRecurrence): string | null {
    if (!["DAILY", "WEEKDAYS", "WEEKLY", "MONTHLY", "YEARLY", "CUSTOM"].includes(repeat.frequency)) return "Choose a valid repetition pattern.";
    if (!Number.isInteger(repeat.interval) || repeat.interval < 1 || repeat.interval > 366) return "Repeat intervals must be between 1 and 366.";
    try { new Intl.DateTimeFormat("en", { timeZone: repeat.timezone }).format(); } catch { return "Choose a valid timezone."; }
    if (repeat.days_of_week?.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) return "Choose valid weekdays.";
    if (repeat.count !== undefined && (!Number.isInteger(repeat.count) || repeat.count < 1 || repeat.count > 10000)) return "Choose between 1 and 10,000 occurrences.";
    if (repeat.until && (!/^\d{4}-\d{2}-\d{2}$/.test(repeat.until) || !Number.isFinite(Date.parse(repeat.until)))) return "Choose a valid repetition end date.";
    if (repeat.until && repeat.count !== undefined) return "Choose an end date or occurrence count.";
    return null;
}

/** Prepare durable, idempotent occurrences for the requested viewport. */
export async function ensureEventOccurrences(db: SupabaseClient, userId: string, from: Date, to: Date): Promise<string | null> {
    const { error } = await db.rpc("ensure_event_occurrences", { p_user_id: userId, p_from: from.toISOString(), p_to: to.toISOString() });
    return error?.message ?? null;
}
