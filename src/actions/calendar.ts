"use server";

import { enqueueGoogleCalendarUpsert } from "@/actions/tasks/helpers";
import type { EventEditDraft } from "@/components/calendar/EventEditorDialog";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import {
    updateEventRangeForUser,
    setEventColorForUser,
    createBlockForUser,
    deleteBlockForUser,
    loadCalendarRange,
    updateBlockForUser,
    setBlockColorForUser,
} from "@/lib/calendar/service";
import type { BlockTarget, CalendarBlock, CalendarWeekData } from "@/lib/calendar/types";

async function getAuthedClient() {
    const supabase = await createClient();
    const { data: claimsData } = await supabase.auth.getClaims();
    const userId = claimsData?.claims.sub;
    const user = userId ? { id: userId } : null;
    return { supabase: supabase as unknown as SupabaseClient, user };
}

export async function setTimeBlockColor(blockId: string, color: string | null): Promise<{ block?: CalendarBlock; error?: string }> {
    const { supabase, user } = await getAuthedClient();
    if (!user) return { error: "Not authenticated" };
    return setBlockColorForUser(supabase, user.id, blockId, color);
}

export async function getCalendarWeek(rangeStartIso: string, rangeEndIso: string): Promise<{ data?: CalendarWeekData; error?: string }> {
    const { supabase, user } = await getAuthedClient();
    if (!user) return { error: "Not authenticated" };
    return loadCalendarRange(supabase, user.id, rangeStartIso, rangeEndIso);
}

export async function createTimeBlock(target: BlockTarget, startIso: string, endIso: string): Promise<{ block?: CalendarBlock; error?: string }> {
    const { supabase, user } = await getAuthedClient();
    if (!user) return { error: "Not authenticated" };
    return createBlockForUser(supabase, user.id, target, startIso, endIso);
}

export async function updateTimeBlock(blockId: string, startIso: string, endIso: string): Promise<{ block?: CalendarBlock; error?: string }> {
    const { supabase, user } = await getAuthedClient();
    if (!user) return { error: "Not authenticated" };
    return updateBlockForUser(supabase, user.id, blockId, startIso, endIso);
}

export async function deleteTimeBlock(blockId: string): Promise<{ success?: true; error?: string }> {
    const { supabase, user } = await getAuthedClient();
    if (!user) return { error: "Not authenticated" };
    return deleteBlockForUser(supabase, user.id, blockId);
}

export async function updateCalendarEvent(eventId: string, startIso: string, endIso: string): Promise<{ error?: string }> {
    const { supabase, user } = await getAuthedClient();
    if (!user) return { error: "Not authenticated" };
    const result = await updateEventRangeForUser(supabase, user.id, eventId, startIso, endIso);
    if (!result.error) await enqueueGoogleCalendarUpsert(user.id, eventId);
    return result;
}

export async function setCalendarEventColor(eventId: string, color: string | null): Promise<{ error?: string }> {
    const { supabase, user } = await getAuthedClient();
    if (!user) return { error: "Not authenticated" };
    return setEventColorForUser(supabase, user.id, eventId, color);
}

export async function editCalendarEvent(eventId: string, draft: EventEditDraft): Promise<{ error?: string }> {
    const { supabase, user } = await getAuthedClient();
    if (!user) return { error: "Not authenticated" };
    const { data: event } = await supabase.from("tasks").select("id,recurrence_rule_id").eq("id",eventId).eq("user_id",user.id).maybeSingle();
    if (!event) return { error: "Event not found." };
    if (event.recurrence_rule_id) {
        const { error } = await supabase.rpc("edit_event_series", { p_task_id:eventId,p_scope:draft.scope,p_operation:draft.operation,p_start:draft.startIso,p_end:draft.endIso,p_title:draft.title });
        if (error) return { error:error.message };
    } else {
        if (draft.operation !== "update") return { error:"Use the event deletion action." };
        if (!draft.title.trim() || draft.title.length>500) return { error:"Choose an event title of 1–500 characters." };
        const result=await updateEventRangeForUser(supabase,user.id,eventId,draft.startIso,draft.endIso);
        if(result.error)return result;
        const { error }=await supabase.from("tasks").update({title:draft.title.trim()}).eq("id",eventId).eq("user_id",user.id);
        if(error)return {error:error.message};
    }
    if (draft.operation === "update") {
        const { error } = await supabase.from("task_time_blocks").delete().eq("task_id",eventId).eq("user_id",user.id);
        if (error) return { error:error.message };
    }
    await enqueueGoogleCalendarUpsert(user.id,eventId);
    return {};
}
