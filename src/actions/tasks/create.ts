"use server";

import { validateEventRange } from "@/lib/calendar/event-range";
import { revalidatePath } from "next/cache";
import { type SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { ensureEventOccurrences, validateEventRecurrence, type EventRecurrence } from "@/lib/event-series";
import { type Database, type Task } from "@/lib/types";
import { resolveWebUserClientInstanceId } from "@/lib/user-client-instance";
import { parseProofRequiredFromTitle, parseTaskDescription } from "@/lib/task-title-parser";
import {
    resolveEventColorFromTitle,
    validateEventColorUsage,
} from "@/lib/task-title-event-color";
import { resolveEventSchedule } from "@/lib/task-title-event-time";
import { DEFAULT_FAILURE_COST_CENTS, DEFAULT_EVENT_DURATION_MINUTES } from "@/lib/constants";
import { buildDefaultDeadlineReminderRows } from "@/lib/task-reminder-defaults";
import { getCurrencySymbol, getFailureCostBounds, isValidFailureCostCents, normalizeCurrency } from "@/lib/currency";
import {
    createTaskSchema,
    normalizeTaskTitleAndSyncKind,
    normalizeSubtaskTitles,
    normalizeSubtasksFromFormData,
    parseRequiresProofFromFormData,
    getDefaultTaskDeadline,
    normalizeRemindersFromFormData,
    normalizeUrgentRemindersFromFormData,
    buildManualReminderOffsetsFromDeadline,
    parseRequiredPomoMinutesFromFormData,
    insertTaskReminders,
    insertTaskReminderRows,
    insertTaskSubtasks,
    invalidatePendingVoucherRequestsCache,
    enqueueGoogleCalendarUpsert,
    revalidateTaskSurfaces,
    RecurrenceRuleTable,
    TITLE_REQUIRED_ERROR,
    PAST_DEADLINE_ERROR,
    INVALID_DEADLINE_ERROR,
    EVENT_BOUNDARY_REQUIRED_ERROR,
    INVALID_EVENT_START_ERROR,
    INVALID_EVENT_END_ERROR,
    EVENT_END_NOT_AFTER_START_ERROR,
} from "./helpers";

export async function createTaskSimple(title: string, subtasksInput?: string[], deadlineIso?: string, schedule?: { startIso: string; endIso: string; recurrence?: EventRecurrence }) {
    const parsedDescription = parseTaskDescription(title);
    const parserSourceTitle = parsedDescription.taskInput;
    const parsedTaskSimple = createTaskSchema.safeParse({ title: parserSourceTitle });
    if (!parsedTaskSimple.success) {
        return { error: parsedTaskSimple.error.issues[0].message };
    }

    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) return { error: "Not authenticated" };
    const actorUserClientInstanceId = await resolveWebUserClientInstanceId(user.id);

    const requiresProof = parseProofRequiredFromTitle(parserSourceTitle);
    const normalizedTitle = normalizeTaskTitleAndSyncKind(parserSourceTitle);
    const colorValidation = validateEventColorUsage(parserSourceTitle, normalizedTitle.googleSyncForTask);
    if (colorValidation.error) {
        return { error: colorValidation.error };
    }
    const colorSelection = resolveEventColorFromTitle(parserSourceTitle);
    const googleEventColorId = normalizedTitle.googleSyncForTask ? colorSelection.colorId : null;
    if (!normalizedTitle.normalizedTitle) {
        return { error: TITLE_REQUIRED_ERROR };
    }

    if (deadlineIso !== undefined) {
        if (!Number.isFinite(Date.parse(deadlineIso))) return { error: INVALID_DEADLINE_ERROR };
        if (Date.parse(deadlineIso) <= Date.now()) return { error: PAST_DEADLINE_ERROR };
        if (!schedule && (normalizedTitle.googleSyncForTask || normalizedTitle.isStrict)) {
            return { error: "Create a regular task here. Use the Tasks page to create an event." };
        }
    }

    if (schedule) {
        const rangeError = validateEventRange(Date.parse(schedule.startIso), Date.parse(schedule.endIso));
        if (rangeError) return { error: rangeError };
        if (!deadlineIso || Date.parse(schedule.endIso) > Date.parse(deadlineIso)) return { error: "The event must end by its accountability deadline." };
    }

    const normalizedSubtasks = normalizeSubtaskTitles(subtasksInput ?? []);
    if (normalizedSubtasks.error) {
        return { error: normalizedSubtasks.error };
    }

    const { data: profileDefaults } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", user.id)
        .maybeSingle();

    const { data: friends } = await supabase
        .from("friendships")
        .select("friend_id")
        .eq("user_id", user.id);

    const friendIds = new Set(((friends as any[]) || []).map((f) => f.friend_id));
    const preferredVoucherId = (profileDefaults as any)?.default_voucher_id as string | null | undefined;
    const defaultVoucherId =
        preferredVoucherId === user.id
            ? user.id
            : preferredVoucherId && friendIds.has(preferredVoucherId)
                ? preferredVoucherId
                : user.id;

    const defaultFailureCostCents =
        ((profileDefaults as any)?.default_failure_cost_cents as number | undefined) ??
        DEFAULT_FAILURE_COST_CENTS;
    const defaultEventDurationMinutesRaw = Number((profileDefaults as any)?.default_event_duration_minutes);
    const defaultEventDurationMinutes =
        Number.isInteger(defaultEventDurationMinutesRaw) &&
            defaultEventDurationMinutesRaw >= 1 &&
            defaultEventDurationMinutesRaw <= 720
            ? defaultEventDurationMinutesRaw
            : DEFAULT_EVENT_DURATION_MINUTES;
    const { AI_PROFILE_ID: AI_ID_SIMPLE } = await import("@/lib/ai-voucher/constants");

    const defaultTaskDeadlineTime = (profileDefaults as any)?.default_task_deadline_time as string | undefined;
    let deadline = deadlineIso ? new Date(deadlineIso) : getDefaultTaskDeadline(defaultTaskDeadlineTime);
    let eventStartAtIso: string | null = null;
    let eventEndAtIso: string | null = null;
    let shouldAutoCompletePastEvent = false;
    const creationNow = new Date();
    const creationNowIso = creationNow.toISOString();

    if (normalizedTitle.googleSyncForTask) {
        const eventResolution = resolveEventSchedule({
            rawTitle: parserSourceTitle,
            anchorDate: deadline,
            defaultDurationMinutes: defaultEventDurationMinutes,
        });

        if (eventResolution.error || !eventResolution.startDate || !eventResolution.endDate) {
            return { error: eventResolution.error || "Event time is invalid." };
        }

        deadline = eventResolution.endDate;
        eventStartAtIso = eventResolution.startDate.toISOString();
        eventEndAtIso = eventResolution.endDate.toISOString();
        shouldAutoCompletePastEvent =
            eventResolution.startDate.getTime() <= creationNow.getTime() &&
            eventResolution.endDate.getTime() <= creationNow.getTime();
    }

    const finalRequiresProofSimple = defaultVoucherId === AI_ID_SIMPLE || requiresProof || Boolean((profileDefaults as { default_requires_proof_for_all_tasks?: boolean } | null)?.default_requires_proof_for_all_tasks);
    if (schedule?.recurrence) {
        const repeatError=validateEventRecurrence(schedule.recurrence);
        if(repeatError)return {error:repeatError};
        const { data: taskId,error }=await (supabase as unknown as SupabaseClient).rpc("create_calendar_series",{
            p_title:normalizedTitle.normalizedTitle,p_description:parsedDescription.description,p_voucher_id:defaultVoucherId,p_failure_cost_cents:defaultFailureCostCents,p_requires_proof:finalRequiresProofSimple,
            p_start:schedule.startIso,p_end:schedule.endIso,p_deadline:deadline.toISOString(),p_repeat:schedule.recurrence,p_subtasks:normalizedSubtasks.titles,
        });
        if(error || !taskId)return {error:error?.message || "Could not create event series."};
        revalidateTaskSurfaces(String(taskId),user.id);
        return {success:true,taskId:String(taskId)};
    }

    const { data: task, error } = await (supabase.from("tasks") as any)
        .insert({
            user_id: user.id,
            voucher_id: defaultVoucherId,
            title: normalizedTitle.normalizedTitle,
            creation_input: title,
            description: parsedDescription.description,
            failure_cost_cents: defaultFailureCostCents,
            requires_proof: finalRequiresProofSimple,
            deadline: deadline.toISOString(),
            event_start_at: schedule?.startIso,
            event_end_at: schedule?.endIso,
            status: shouldAutoCompletePastEvent ? "ACCEPTED" : "ACTIVE",
            marked_completed_at: shouldAutoCompletePastEvent ? creationNowIso : null,
            voucher_response_deadline: null,
            google_sync_for_task: normalizedTitle.googleSyncForTask,
            google_event_start_at: eventStartAtIso,
            google_event_end_at: eventEndAtIso,
            google_event_color_id: googleEventColorId,
            created_by_user_client_instance_id: actorUserClientInstanceId,
        })
        .select()
        .single();

    if (error) throw new Error(error.message);

    const seededDefaultReminders = buildDefaultDeadlineReminderRows({
        parentTaskId: (task as any).id,
        userId: user.id,
        deadline,
        deadlineOneHourWarningEnabled: true,
        deadlineFinalWarningEnabled: true,
        deadlineDueWarningEnabled: true,
        now: new Date(),
    });
    await insertTaskReminderRows(supabase as SupabaseClient<Database>, seededDefaultReminders, { ignoreDuplicates: true });

    if (!shouldAutoCompletePastEvent && normalizedSubtasks.titles.length > 0) {
        await insertTaskSubtasks(supabase as SupabaseClient<Database>, user.id, (task as any).id, normalizedSubtasks.titles);
    }

    await enqueueGoogleCalendarUpsert(user.id, (task as any).id);
    invalidatePendingVoucherRequestsCache(defaultVoucherId);
    revalidateTaskSurfaces((task as any).id, user.id);
    return { success: true, taskId: (task as any).id };
}

export async function getCachedActiveTasksForUser(userId: string) {
    if (!userId) return [];

    const supabase=await createClient();
    const { data:{user} }=await supabase.auth.getUser();
    if(user?.id!==userId)return [];
    const now=new Date();
    const prepareError=await ensureEventOccurrences(supabase as unknown as SupabaseClient,userId,new Date(now.getTime()-86400000),new Date(now.getTime()+365*86400000));
    if(prepareError)throw new Error(prepareError);
    const tasks: Task[]=[];
    for(let page=0;page<100;page++){
        const {data,error}=await supabase.from("tasks").select("*, recurrence_rule:recurrence_rules(paused_at)").eq("user_id",userId).in("status",["ACTIVE","POSTPONED"]).order("deadline",{ascending:true}).order("id",{ascending:true}).range(page*500,(page+1)*500-1);
        if(error)throw new Error(error.message);
        tasks.push(...(data || []));
        if(!data || data.length<500)return tasks;
    }
    throw new Error("Too many upcoming events. Narrow the date range.");
}

export async function createTask(formData: FormData) {
    const supabase: SupabaseClient<Database> = await createClient();
    const {
        data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
        return { error: "Not authenticated" };
    }
    const actorUserClientInstanceId = await resolveWebUserClientInstanceId(user.id);

    const submittedTitle = formData.get("title") as string;
    const rawTitleForm = formData.get("rawTitle");
    const rawTitle =
        typeof rawTitleForm === "string" && rawTitleForm.trim()
            ? rawTitleForm
            : (submittedTitle || "");
    const creationInput = rawTitle || submittedTitle || "";
    const parsedDescription = parseTaskDescription(creationInput);
    const parserSourceTitle = parsedDescription.taskInput;
    const titleSelection = normalizeTaskTitleAndSyncKind(parserSourceTitle);
    const title = normalizeTaskTitleAndSyncKind(submittedTitle || rawTitle).normalizedTitle;
    const requiresProofInput = parseRequiresProofFromFormData(
        formData.get("requiresProof"),
        parseProofRequiredFromTitle(parserSourceTitle)
    );
    const colorValidation = validateEventColorUsage(parserSourceTitle, titleSelection.googleSyncForTask);
    if (colorValidation.error) {
        return { error: colorValidation.error };
    }
    const colorSelection = resolveEventColorFromTitle(parserSourceTitle);
    const googleEventColorId = titleSelection.googleSyncForTask ? colorSelection.colorId : null;
    const submittedDescription = formData.get("description");
    const description =
        parsedDescription.description ??
        (typeof submittedDescription === "string" && submittedDescription.trim()
            ? submittedDescription.trim()
            : null);
    const failureCostMajor = Number(formData.get("failureCost"));
    const deadline = formData.get("deadline") as string;
    const submittedEventStartIsoRaw = formData.get("eventStartIso");
    const submittedEventStartIso =
        typeof submittedEventStartIsoRaw === "string"
            ? submittedEventStartIsoRaw.trim()
            : "";
    const submittedEventEndIsoRaw = formData.get("eventEndIso");
    const submittedEventEndIso =
        typeof submittedEventEndIsoRaw === "string"
            ? submittedEventEndIsoRaw.trim()
            : "";
    const includeDefaultOneHourReminderRaw = formData.get("includeDefaultOneHourReminder");
    const includeDefaultTenMinuteReminderRaw = formData.get("includeDefaultTenMinuteReminder");
    const includeDefaultOneHourReminder =
        includeDefaultOneHourReminderRaw == null
            ? true
            : String(includeDefaultOneHourReminderRaw).toLowerCase() !== "false";
    const includeDefaultTenMinuteReminder =
        includeDefaultTenMinuteReminderRaw == null
            ? true
            : String(includeDefaultTenMinuteReminderRaw).toLowerCase() !== "false";
    const voucherId = formData.get("voucherId") as string;
    const subtasksInput = normalizeSubtasksFromFormData(formData.get("subtasks"));
    const requiredPomoInput = parseRequiredPomoMinutesFromFormData(formData.get("requiredPomoMinutes"));

    const parsedCreateTask = createTaskSchema.safeParse({ title: title || "" });
    if (!parsedCreateTask.success) {
        return { error: parsedCreateTask.error.issues[0].message };
    }

    if (!title) {
        return { error: TITLE_REQUIRED_ERROR };
    }

    if (!deadline || !voucherId || !Number.isFinite(failureCostMajor)) {
        return { error: "Missing required fields" };
    }
    if (subtasksInput.error) {
        return { error: subtasksInput.error };
    }
    if (requiredPomoInput.error) {
        return { error: requiredPomoInput.error };
    }
    if (requiresProofInput.error) {
        return { error: requiresProofInput.error };
    }

    const { data: reminderDefaultsProfile } = await supabase
        .from("profiles")
        .select("deadline_one_hour_warning_enabled, deadline_final_warning_enabled, deadline_due_warning_enabled, currency, default_event_duration_minutes")
        .eq("id", user.id as any)
        .maybeSingle();

    const ownerCurrency = normalizeCurrency((reminderDefaultsProfile as { currency?: unknown } | null)?.currency);
    const failureCostBounds = getFailureCostBounds(ownerCurrency);
    const failureCostCents = Math.round(failureCostMajor * 100);

    const parsedDeadline = new Date(deadline);
    if (Number.isNaN(parsedDeadline.getTime())) {
        return { error: INVALID_DEADLINE_ERROR };
    }
    if (!titleSelection.googleSyncForTask && parsedDeadline.getTime() <= Date.now()) {
        return { error: PAST_DEADLINE_ERROR };
    }
    if (titleSelection.isStrict && !titleSelection.googleSyncForTask) {
        return { error: "-bound requires an event. Add -event to the title." };
    }
    const validatedDeadline = parsedDeadline;
    let eventStartAtIso: string | null = null;
    let eventEndAtIso: string | null = null;
    let shouldAutoCompletePastEvent = false;
    const creationNow = new Date();
    const creationNowIso = creationNow.toISOString();
    if (titleSelection.googleSyncForTask) {
        if (!submittedEventStartIso || !submittedEventEndIso) {
            return { error: EVENT_BOUNDARY_REQUIRED_ERROR };
        }

        const parsedEventStart = new Date(submittedEventStartIso);
        if (Number.isNaN(parsedEventStart.getTime())) {
            return { error: INVALID_EVENT_START_ERROR };
        }

        const parsedEventEnd = new Date(submittedEventEndIso);
        if (Number.isNaN(parsedEventEnd.getTime())) {
            return { error: INVALID_EVENT_END_ERROR };
        }
        if (parsedEventEnd.getTime() <= parsedEventStart.getTime()) {
            return { error: EVENT_END_NOT_AFTER_START_ERROR };
        }

        validatedDeadline.setTime(parsedEventEnd.getTime());
        eventStartAtIso = parsedEventStart.toISOString();
        eventEndAtIso = parsedEventEnd.toISOString();
        shouldAutoCompletePastEvent =
            parsedEventStart.getTime() <= creationNow.getTime() &&
            parsedEventEnd.getTime() <= creationNow.getTime();
    }
    const remindersInput = normalizeRemindersFromFormData(formData.get("reminders"), validatedDeadline);
    if (remindersInput.error) {
        return { error: remindersInput.error };
    }
    const urgentReminderMs = normalizeUrgentRemindersFromFormData(formData.get("urgentReminders"));
    const manualReminderOffsetsMs = buildManualReminderOffsetsFromDeadline(
        validatedDeadline,
        remindersInput.reminderDates
    );
    const alarmReminderOffsetsMs = buildManualReminderOffsetsFromDeadline(
        validatedDeadline,
        Array.from(urgentReminderMs.values()).map((ms) => new Date(ms))
    );
    const eventDurationMinutes = eventStartAtIso
        ? Math.max(1, Math.round((validatedDeadline.getTime() - new Date(eventStartAtIso).getTime()) / (1000 * 60)))
        : null;

    if (!isValidFailureCostCents(failureCostCents, failureCostBounds)) {
        const currencySymbol = getCurrencySymbol(ownerCurrency);
        return {
            error: `Failure cost must be between ${currencySymbol}${failureCostBounds.minMajor} and ${currencySymbol}${failureCostBounds.maxMajor}, in ${currencySymbol}${failureCostBounds.step} increments.`,
        };
    }

    const { AI_PROFILE_ID } = await import("@/lib/ai-voucher/constants");
    const isAiVoucher = voucherId === AI_PROFILE_ID;

    if (voucherId !== (user as any).id) {
        const { data: friendship } = await supabase
            .from("friendships")
            .select("*")
            .eq("user_id", (user as any).id)
            .eq("friend_id", voucherId as any)
            .single();

        if (!friendship) {
            return { error: "You can only assign yourself or friends as vouchers" };
        }
    }

    const finalRequiresProof = isAiVoucher ? true : requiresProofInput.requiresProof;

    const recurrenceType = formData.get("recurrenceType") as string;
    const recurrenceInterval = parseInt(formData.get("recurrenceInterval") as string || "1");
    const recurrenceDaysStr = formData.get("recurrenceDays") as string;
    const recurrenceDays = recurrenceDaysStr ? JSON.parse(recurrenceDaysStr) : undefined;
    const userTimezone = formData.get("userTimezone") as string;

    let recurrenceRuleId: string | null = null;

    if (recurrenceType && userTimezone) {
        const initialDeadlineDate = validatedDeadline;
        const timeFormatter = new Intl.DateTimeFormat("en-GB", {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
            hourCycle: 'h23',
            timeZone: userTimezone
        });
        const timeOfDay = timeFormatter.format(initialDeadlineDate);

        const ruleConfig = {
            frequency: recurrenceType,
            interval: recurrenceInterval,
            days_of_week: recurrenceDays,
            time_of_day: timeOfDay
        };

        const { data: rule, error: ruleError } = await (supabase.from(RecurrenceRuleTable) as any)
            .insert({
                user_id: (user as any).id,
                voucher_id: voucherId,
                title,
                description: description || null,
                failure_cost_cents: failureCostCents,
                required_pomo_minutes: requiredPomoInput.requiredPomoMinutes,
                requires_proof: finalRequiresProof,
                rule_config: ruleConfig,
                timezone: userTimezone,
                google_sync_for_rule: titleSelection.googleSyncForTask,
                google_event_duration_minutes: eventDurationMinutes,
                google_event_color_id: googleEventColorId,
                manual_reminder_offsets_ms: manualReminderOffsetsMs,
                alarm_reminder_offsets_ms: alarmReminderOffsetsMs,
            })
            .select()
            .single();

        if (ruleError) {
            return { error: "Failed to create recurrence rule: " + ruleError.message };
        }
        recurrenceRuleId = (rule as any).id;
    }

    const { data: task, error } = await (supabase.from("tasks" as any) as any)
        .insert({
            user_id: (user as any).id,
            voucher_id: voucherId,
            title,
            creation_input: creationInput,
            description: description || null,
            failure_cost_cents: failureCostCents,
            required_pomo_minutes: requiredPomoInput.requiredPomoMinutes,
            requires_proof: finalRequiresProof,
            deadline: validatedDeadline.toISOString(),
            status: shouldAutoCompletePastEvent ? "ACCEPTED" : "ACTIVE",
            marked_completed_at: shouldAutoCompletePastEvent ? creationNowIso : null,
            voucher_response_deadline: null,
            start_at: titleSelection.isStrict ? eventStartAtIso : null,
            is_strict: titleSelection.isStrict,
            google_sync_for_task: titleSelection.googleSyncForTask,
            google_event_start_at: eventStartAtIso,
            google_event_end_at: eventEndAtIso,
            google_event_color_id: googleEventColorId,
            recurrence_rule_id: recurrenceRuleId,
            created_by_user_client_instance_id: actorUserClientInstanceId,
        })
        .select()
        .single();

    if (error) {
        return { error: error.message };
    }

    const reminderInsert = await insertTaskReminders(
        supabase,
        (user as any).id,
        (task as any).id,
        remindersInput.reminderDates,
        urgentReminderMs
    );
    if (reminderInsert.error) {
        return { error: reminderInsert.error };
    }

    const seededDefaultReminders = buildDefaultDeadlineReminderRows({
        parentTaskId: (task as any).id,
        userId: (user as any).id,
        deadline: validatedDeadline,
        deadlineOneHourWarningEnabled:
            (((reminderDefaultsProfile as any)?.deadline_one_hour_warning_enabled as boolean | undefined) ?? true) &&
            includeDefaultOneHourReminder,
        deadlineFinalWarningEnabled:
            (((reminderDefaultsProfile as any)?.deadline_final_warning_enabled as boolean | undefined) ?? true) &&
            includeDefaultTenMinuteReminder,
        deadlineDueWarningEnabled:
            ((reminderDefaultsProfile as any)?.deadline_due_warning_enabled as boolean | undefined) ?? true,
        urgentReminderMs,
        now: new Date(),
    });
    const seededReminderInsert = await insertTaskReminderRows(
        supabase,
        seededDefaultReminders,
        { ignoreDuplicates: true }
    );
    if (seededReminderInsert.error) {
        return { error: seededReminderInsert.error };
    }

    if (!shouldAutoCompletePastEvent) {
        const subtaskInsert = await insertTaskSubtasks(
            supabase,
            (user as any).id,
            (task as any).id,
            subtasksInput.titles
        );
        if (subtaskInsert.error) {
            return { error: subtaskInsert.error };
        }
    }

    const taskEvents: Array<Record<string, unknown>> = [{
        task_id: (task as any).id,
        event_type: "ACTIVE",
        actor_id: (user as any).id,
        actor_user_client_instance_id: actorUserClientInstanceId,
        from_status: "ACTIVE",
        to_status: "ACTIVE",
        metadata: {
            title,
            deadline: validatedDeadline.toISOString(),
            failure_cost_cents: failureCostCents,
            recurrence_rule_id: recurrenceRuleId,
            reminder_count: remindersInput.reminderDates.length,
            required_pomo_minutes: requiredPomoInput.requiredPomoMinutes,
            requires_proof: finalRequiresProof,
        },
    }];
    if (shouldAutoCompletePastEvent) {
        taskEvents.push({
            task_id: (task as any).id,
            event_type: "MARK_COMPLETE",
            actor_id: (user as any).id,
            actor_user_client_instance_id: actorUserClientInstanceId,
            from_status: "ACTIVE",
            to_status: "ACCEPTED",
            metadata: {
                auto_completed_past_event: true,
                auto_accepted: true,
            },
        });
    }
    await supabase.from("task_events").insert(taskEvents as any);

    await enqueueGoogleCalendarUpsert((user as any).id, (task as any).id);

    if(recurrenceRuleId){
        const prepareError=await ensureEventOccurrences(supabase as unknown as SupabaseClient,user.id,new Date(Date.now()-86400000),new Date(Date.now()+90*86400000));
        if(prepareError)console.error("Could not prepare recurring event cache",prepareError);
    }
    invalidatePendingVoucherRequestsCache(voucherId);
    revalidatePath("/friends");
    revalidateTaskSurfaces((task as any).id, (user as any).id);
    return {
        success: true,
        taskId: (task as any).id,
        recurrenceRuleId,
    };
}
