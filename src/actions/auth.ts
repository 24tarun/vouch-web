"use server";

import { MAX_FUTURE_TASKS_HORIZON_DAYS, MIN_FUTURE_TASKS_HORIZON_DAYS } from "@/lib/future-task-visibility";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { authLimiter, signupLimiter, passwordResetLimiter, checkRateLimit } from "@/lib/rate-limit";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/types";
import { deleteAccountByUserId } from "@/lib/account/delete-account";
import {
    getCurrencySymbol,
    getFailureCostBounds,
    isValidFailureCostCents,
    isSupportedCurrency,
    normalizeCurrency,
    type SupportedCurrency,
} from "@/lib/currency";
import { invalidatePendingVoucherRequestsCache } from "@/lib/cache-tags";
import {
    DEFAULT_FAILURE_COST_CENTS,
    DEFAULT_EVENT_DURATION_MINUTES,
    DEFAULT_POMO_DURATION_MINUTES,
    MAX_POMO_DURATION_MINUTES,
} from "@/lib/constants";
import { resolveWebUserClientInstanceId } from "@/lib/user-client-instance";

type PomoAutoEndSource = "sign_out_auto_end";
type ProfileRow = Database["public"]["Tables"]["profiles"]["Row"];
const DEFAULT_APP_URL = "http://localhost:3000";

const signInSchema = z.object({
    identifier: z.string().trim().min(1, "Email or username is required"),
    password: z.string().min(8, "Password must be at least 8 characters"),
});

const signUpSchema = z.object({
    email: z.string().email("Invalid email address"),
    password: z.string().min(8, "Password must be at least 8 characters"),
});

const usernameSchema = z.string()
    .trim()
    .min(3, "Username must be at least 3 characters")
    .max(30, "Username must be at most 30 characters")
    .regex(/^[a-zA-Z0-9_]+$/, "Username can only contain letters, numbers, and underscores");

const passwordResetSchema = z.object({
    password: z.string().min(8, "Password must be at least 8 characters"),
    confirmPassword: z.string(),
}).refine(data => data.password === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
});

function isValidTimeZone(timeZone: string): boolean {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
        return true;
    } catch {
        return false;
    }
}

function getAppUrl(): string {
    return (process.env.NEXT_PUBLIC_APP_URL || DEFAULT_APP_URL).trim().replace(/\/+$/, "");
}

async function autoEndLingeringPomoSession(
    supabase: SupabaseClient<Database>,
    userId: string,
    source: PomoAutoEndSource
) {
    const ownerUserClientInstanceId = await resolveWebUserClientInstanceId(userId);
    if (!ownerUserClientInstanceId) return;
    const sessionResult = await (supabase.from("pomo_sessions") as any)
        .select("*")
        .eq("user_id", userId)
        .eq("owner_user_client_instance_id", ownerUserClientInstanceId)
        .in("status", ["ACTIVE", "PAUSED"])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
    const session = sessionResult.data as any;
    const sessionError = sessionResult.error;

    if (sessionError) {
        console.error("Failed to fetch active pomo during sign-out:", sessionError);
        return;
    }

    if (!session) return;

    const now = new Date();
    const startedAt = session.started_at ? new Date(session.started_at) : now;
    const additionalElapsed = session.status === "ACTIVE"
        ? Math.max(0, Math.floor((now.getTime() - startedAt.getTime()) / 1000))
        : 0;
    const finalElapsed = (session.elapsed_seconds || 0) + additionalElapsed;
    const { data: updatedSession, error: updateError } = await (supabase.from("pomo_sessions") as any)
        .update({
            status: "COMPLETED",
            elapsed_seconds: finalElapsed,
            completed_at: now.toISOString(),
        })
        .eq("id", session.id)
        .eq("user_id", userId)
        .eq("owner_user_client_instance_id", ownerUserClientInstanceId)
        .in("status", ["ACTIVE", "PAUSED"])
        .select("id")
        .maybeSingle();

    if (updateError) {
        console.error("Failed to auto-end active pomo during sign-out:", updateError);
        return;
    }

    if (!updatedSession) return;
    if (!session.task_id) return;

    const { data: task } = await (supabase.from("tasks") as any)
        .select("status")
        .eq("id", session.task_id)
        .eq("user_id", userId)
        .single();

    if (!task?.status) return;

    const { error: eventError } = await (supabase.from("task_events") as any).insert({
        task_id: session.task_id,
        event_type: "POMO_COMPLETED",
        actor_id: userId,
        actor_user_client_instance_id: ownerUserClientInstanceId,
        from_status: task.status,
        to_status: task.status,
        metadata: {
            session_id: session.id,
            duration_minutes: session.duration_minutes,
            elapsed_seconds: finalElapsed,
            source,
        },
    });

    if (eventError && eventError.code !== "23505") {
        console.error("Failed to log auto-ended pomo event:", eventError);
    }

    revalidatePath("/tasks");
    revalidatePath(`/tasks/${session.task_id}`);
}

export async function signIn(formData: FormData) {
    const identifier = (formData.get("email") as string | null)?.trim() || "";
    const password = formData.get("password") as string;
    const supabase = await createClient();

    const parsedSignIn = signInSchema.safeParse({ identifier, password });
    if (!parsedSignIn.success) {
        return { error: parsedSignIn.error.issues[0].message };
    }

    const { limited: signInLimited } = await checkRateLimit(authLimiter, `signin:${identifier.toLowerCase()}`);
    if (signInLimited) {
        return { error: "Too many attempts. Please try again later." };
    }

    let emailToUse = identifier;
    const looksLikeEmail = identifier.includes("@");
    if (!looksLikeEmail) {
        const { data: matchedProfile, error: profileLookupError } = await supabase
            .from("profiles")
            .select("email")
            .ilike("username", identifier)
            .maybeSingle();

        if (profileLookupError) {
            console.error("Sign in username lookup error:", profileLookupError);
            return { error: "Authentication failed" };
        }

        const matchedEmail = (matchedProfile as { email?: string | null } | null)?.email?.trim();
        if (!matchedEmail) {
            return { error: "Authentication failed" };
        }
        emailToUse = matchedEmail;
    }

    console.log("Attemping sign in for:", identifier);

    const { error, data } = await supabase.auth.signInWithPassword({
        email: emailToUse,
        password,
    });

    if (error) {
        console.error("Sign in error:", error);
        return { error: error.message };
    }

    if (!data.user) {
        return { error: "Authentication failed" };
    }

    const { data: profile } = await supabase
        .from("profiles")
        .select("id")
        .eq("id", data.user.id)
        .single();

    if (!profile) {
        console.error("No profile found for user:", data.user.id);
        await supabase.auth.signOut();
        return {
            error: "Profile not found. Please contact support or try signing up again."
        };
    }

    revalidatePath("/", "layout");
    return { success: true as const };
}

export async function signUp(formData: FormData) {
    const email = formData.get("email") as string;
    const password = formData.get("password") as string;
    const privacyPolicyAccepted = formData.get("privacyPolicyAccepted");
    const privacyPolicyClicked = formData.get("privacyPolicyClicked");
    const supabase = await createClient();

    const parsedSignUp = signUpSchema.safeParse({ email, password });
    if (!parsedSignUp.success) {
        return { error: parsedSignUp.error.issues[0].message };
    }
    if (privacyPolicyClicked !== "true") {
        return { error: "Please open the Privacy Policy before signing up." };
    }
    if (privacyPolicyAccepted !== "true") {
        return { error: "You must accept the Privacy Policy to create an account." };
    }

    const { limited: signUpLimited } = await checkRateLimit(signupLimiter, `signup:${email}`);
    if (signUpLimited) {
        return { error: "Too many attempts. Please try again later." };
    }

    const appUrl = getAppUrl();
    const emailConfirmationRedirectTo = `${appUrl}/auth/callback?next=${encodeURIComponent("/email-confirmed")}`;

    console.log("Attemping sign up for:", email);

    const { error, data } = await supabase.auth.signUp({
        email,
        password,
        options: {
            emailRedirectTo: emailConfirmationRedirectTo,
            data: {
                username: email.split("@")[0],
                privacy_policy_accepted_at: new Date().toISOString(),
            },
        },
    });

    if (error) {
        console.error("Sign up error:", error);
        return { error: error.message };
    }

    console.log("Sign up successful. User ID:", data.user?.id);

    return { success: true, message: "Check your email to confirm your account!" };
}

export async function requestPasswordReset(formData: FormData) {
    const email = (formData.get("email") as string | null)?.trim() || "";
    if (!email) {
        return { error: "Email is required." };
    }

    const parsedEmail = z.string().email("Invalid email address").safeParse(email);
    if (!parsedEmail.success) {
        return { error: parsedEmail.error.issues[0].message };
    }

    const { limited: pwResetLimited } = await checkRateLimit(passwordResetLimiter, `pwreset:${email}`);
    if (pwResetLimited) {
        return { error: "Too many attempts. Please try again later." };
    }

    const supabase = await createClient();
    const appUrl = getAppUrl();
    const resetRedirectTo = `${appUrl}/auth/callback?next=${encodeURIComponent("/reset-password")}`;

    const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: resetRedirectTo,
    });

    if (error) {
        console.error("Password reset request error:", error);
        return { error: error.message };
    }

    return {
        success: true,
        message: "If an account exists for this email, a password reset link has been sent.",
    };
}

export async function completePasswordReset(formData: FormData) {
    const password = (formData.get("password") as string | null) || "";
    const confirmPassword = (formData.get("confirmPassword") as string | null) || "";

    const parsedReset = passwordResetSchema.safeParse({ password, confirmPassword });
    if (!parsedReset.success) {
        return { error: parsedReset.error.issues[0].message };
    }

    const supabase = await createClient();
    const {
        data: { user },
        error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user) {
        return { error: "Reset link is invalid or has expired. Please request a new one." };
    }

    const { error } = await supabase.auth.updateUser({
        password,
    });

    if (error) {
        console.error("Password reset completion error:", error);
        return { error: error.message };
    }

    await supabase.auth.signOut();
    revalidatePath("/", "layout");

    return {
        success: true,
        message: "Password updated successfully. Please sign in with your new password.",
    };
}

export async function signOut() {
    const supabase = await createClient();
    const {
        data: { user },
    } = await supabase.auth.getUser();

    if (user) {
        await autoEndLingeringPomoSession(supabase, user.id, "sign_out_auto_end");
        const { error: resetTipsError } = await (supabase.from("profiles" as any) as any)
            .update({ hide_tips: false } as any)
            .eq("id", user.id as any);

        if (resetTipsError) {
            console.error("Failed to reset hide_tips on sign out:", resetTipsError.message);
        }
    }

    await supabase.auth.signOut({ scope: 'local' });
    revalidatePath("/", "layout");
    redirect("https://tas.tarunh.com");
}

export async function deleteAccount(): Promise<{ success: true } | { error: string }> {
    const supabase = await createClient();
    const {
        data: { user },
        error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user) {
        return { error: "Not authenticated" };
    }

    const result = await deleteAccountByUserId(user.id, supabase);
    if ("error" in result) {
        return result;
    }

    revalidatePath("/", "layout");
    return { success: true };
}

export async function getActiveVoucherTasks():
Promise<{ tasks: Array<{ id: string; title: string; ownerUsername: string }> } | { error: string }> {
    const supabase = await createClient();
    const {
        data: { user },
        error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user) {
        return { error: "Not authenticated" };
    }

    const supabaseAdmin = createAdminClient();
    const { data, error } = await (supabaseAdmin.from("tasks") as any)
        .select("id, title, owner:profiles!tasks_user_id_fkey(username)")
        .eq("voucher_id", user.id as any)
        .in("status", ["ACTIVE", "POSTPONED", "MARKED_COMPLETED", "MARKED_COMPLETE", "AWAITING_VOUCHER", "AWAITING_AI", "AWAITING_USER", "ESCALATED"] as any);

    if (error) {
        return { error: error.message };
    }

    const tasks = ((data as any[]) || []).map((task) => ({
        id: String(task.id),
        title: String(task.title || ""),
        ownerUsername: String(task.owner?.username || "unknown"),
    }));

    return { tasks };
}

export async function getUser() {
    const supabase = await createClient();
    const {
        data: { user },
    } = await supabase.auth.getUser();
    return user;
}

export async function getProfile(): Promise<ProfileRow | null> {
    const supabase = await createClient();
    const {
        data: { user },
    } = await supabase.auth.getUser();

    if (!user) return null;

    const { data: profile } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", user.id)
        .single();

    return (profile as ProfileRow | null) ?? null;
}

export async function updateUserDefaults(formData: FormData) {
    const supabase = await createClient();
    const {
        data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
        return { error: "Not authenticated" };
    }

    const defaultPomoDurationRaw = formData.get("defaultPomoDurationMinutes") as string;
    const defaultEventDurationRaw = formData.get("defaultEventDurationMinutes");
    const defaultTaskDeadlineTimeRaw = formData.get("defaultTaskDeadlineTime");
    const defaultFailureCostRaw = formData.get("defaultFailureCost") as string;
    const defaultVoucherIdRaw = formData.get("defaultVoucherId") as string;
    const deadlineOneHourWarningEnabledRaw = formData.get("deadlineOneHourWarningEnabled");
    const deadlineFinalWarningEnabledRaw = formData.get("deadlineFinalWarningEnabled");
    const deadlineDueWarningEnabledRaw = formData.get("deadlineDueWarningEnabled");
    const voucherCanViewActiveTasksEnabledRaw = formData.get("voucherCanViewActiveTasksEnabled");
    const alwaysShowActiveTasksRaw = formData.get("alwaysShowActiveTasks");
    const showPastTasksRaw = formData.get("showPastTasks");
    const showFutureTasksRaw = formData.get("showFutureTasks");
    const futureTasksHorizonDaysRaw = formData.get("futureTasksHorizonDays");
    const defaultRequiresProofForAllTasksRaw = formData.get("defaultRequiresProofForAllTasks");
    const autoSubmitAfterProofUploadRaw = formData.get("autoSubmitAfterProofUpload");
    const webNotificationsEnabledRaw = formData.get("webNotificationsEnabled");
    const currencyRaw = formData.get("currency");
    const timezoneRaw = formData.get("timezone");
    const timezoneUserSetRaw = formData.get("timezoneUserSet");
    const charityEnabledRaw = formData.get("charityEnabled");
    const selectedCharityIdRaw = formData.get("selectedCharityId");
    const hasTimezoneField = formData.has("timezone");
    const hasTimezoneUserSetField = formData.has("timezoneUserSet");
    const hasCharityEnabledField = formData.has("charityEnabled");
    const hasSelectedCharityField = formData.has("selectedCharityId");

    let currency: SupportedCurrency | undefined;
    if (currencyRaw != null && currencyRaw !== "") {
        if (typeof currencyRaw !== "string" || !isSupportedCurrency(currencyRaw)) {
            return { error: "Currency value is invalid." };
        }
        currency = currencyRaw;
    }

    const { data: currentProfile, error: currentProfileError } = await supabase
        .from("profiles")
        .select("currency, default_event_duration_minutes, default_task_deadline_time, charity_enabled, selected_charity_id, timezone, timezone_user_set, default_requires_proof_for_all_tasks, auto_submit_after_proof_upload")
        .eq("id", user.id)
        .maybeSingle();

    if (currentProfileError) {
        return { error: currentProfileError.message };
    }

    const defaultPomoDurationMinutes = Number(defaultPomoDurationRaw);
    if (
        !Number.isFinite(defaultPomoDurationMinutes) ||
        !Number.isInteger(defaultPomoDurationMinutes) ||
        defaultPomoDurationMinutes < 1 ||
        defaultPomoDurationMinutes > MAX_POMO_DURATION_MINUTES
    ) {
        return {
            error: `Default Pomodoro duration must be an integer between 1 and ${MAX_POMO_DURATION_MINUTES}.`,
        };
    }

    let defaultEventDurationMinutes: number;
    if (typeof defaultEventDurationRaw === "string" && defaultEventDurationRaw.trim() !== "") {
        defaultEventDurationMinutes = Number(defaultEventDurationRaw);
    } else {
        defaultEventDurationMinutes = Number(
            (currentProfile as { default_event_duration_minutes?: unknown } | null)?.default_event_duration_minutes
            ?? DEFAULT_EVENT_DURATION_MINUTES
        );
    }
    if (
        !Number.isFinite(defaultEventDurationMinutes) ||
        !Number.isInteger(defaultEventDurationMinutes) ||
        defaultEventDurationMinutes < 1 ||
        defaultEventDurationMinutes > 720
    ) {
        return { error: "Default event duration must be an integer between 1 and 720 minutes." };
    }

    const defaultTaskDeadlineTime =
        typeof defaultTaskDeadlineTimeRaw === "string" && defaultTaskDeadlineTimeRaw.trim() !== ""
            ? defaultTaskDeadlineTimeRaw.trim()
            : String((currentProfile as { default_task_deadline_time?: unknown } | null)?.default_task_deadline_time ?? "23:00");
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(defaultTaskDeadlineTime)) {
        return { error: "Default task deadline must be a valid time." };
    }

    const nextCurrency = currency ?? normalizeCurrency((currentProfile as { currency?: unknown } | null)?.currency);
    const failureCostBounds = getFailureCostBounds(nextCurrency);
    const defaultFailureCostMajor = Number(defaultFailureCostRaw);
    if (
        !Number.isFinite(defaultFailureCostMajor)
    ) {
        const currencySymbol = getCurrencySymbol(nextCurrency);
        return {
            error: `Default failure cost must be between ${currencySymbol}${failureCostBounds.minMajor} and ${currencySymbol}${failureCostBounds.maxMajor}, in ${currencySymbol}${failureCostBounds.step} increments.`,
        };
    }

    const defaultFailureCostCents = Math.round(defaultFailureCostMajor * 100);
    if (!isValidFailureCostCents(defaultFailureCostCents, failureCostBounds)) {
        const currencySymbol = getCurrencySymbol(nextCurrency);
        return {
            error: `Default failure cost must be between ${currencySymbol}${failureCostBounds.minMajor} and ${currencySymbol}${failureCostBounds.maxMajor}, in ${currencySymbol}${failureCostBounds.step} increments.`,
        };
    }

    const defaultVoucherId = defaultVoucherIdRaw?.trim() ? defaultVoucherIdRaw.trim() : user.id;
    let deadlineOneHourWarningEnabled: boolean | undefined;
    if (deadlineOneHourWarningEnabledRaw != null && deadlineOneHourWarningEnabledRaw !== "") {
        if (typeof deadlineOneHourWarningEnabledRaw !== "string") {
            return { error: "1-hour deadline warning toggle value is invalid." };
        }
        if (deadlineOneHourWarningEnabledRaw !== "true" && deadlineOneHourWarningEnabledRaw !== "false") {
            return { error: "1-hour deadline warning toggle value is invalid." };
        }
        deadlineOneHourWarningEnabled = deadlineOneHourWarningEnabledRaw === "true";
    }
    let deadlineFinalWarningEnabled: boolean | undefined;
    if (deadlineFinalWarningEnabledRaw != null && deadlineFinalWarningEnabledRaw !== "") {
        if (typeof deadlineFinalWarningEnabledRaw !== "string") {
            return { error: "Final deadline warning toggle value is invalid." };
        }
        if (deadlineFinalWarningEnabledRaw !== "true" && deadlineFinalWarningEnabledRaw !== "false") {
            return { error: "Final deadline warning toggle value is invalid." };
        }
        deadlineFinalWarningEnabled = deadlineFinalWarningEnabledRaw === "true";
    }
    let deadlineDueWarningEnabled: boolean | undefined;
    if (deadlineDueWarningEnabledRaw != null && deadlineDueWarningEnabledRaw !== "") {
        if (typeof deadlineDueWarningEnabledRaw !== "string") {
            return { error: "Deadline final call toggle value is invalid." };
        }
        if (deadlineDueWarningEnabledRaw !== "true" && deadlineDueWarningEnabledRaw !== "false") {
            return { error: "Deadline final call toggle value is invalid." };
        }
        deadlineDueWarningEnabled = deadlineDueWarningEnabledRaw === "true";
    }
    let voucherCanViewActiveTasksEnabled: boolean | undefined;
    if (voucherCanViewActiveTasksEnabledRaw != null && voucherCanViewActiveTasksEnabledRaw !== "") {
        if (typeof voucherCanViewActiveTasksEnabledRaw !== "string") {
            return { error: "Voucher active-task visibility toggle value is invalid." };
        }
        if (voucherCanViewActiveTasksEnabledRaw !== "true" && voucherCanViewActiveTasksEnabledRaw !== "false") {
            return { error: "Voucher active-task visibility toggle value is invalid." };
        }
        voucherCanViewActiveTasksEnabled = voucherCanViewActiveTasksEnabledRaw === "true";
    }
    let alwaysShowActiveTasks: boolean | undefined;
    if (alwaysShowActiveTasksRaw != null && alwaysShowActiveTasksRaw !== "") {
        if (typeof alwaysShowActiveTasksRaw !== "string") {
            return { error: "Always-show active tasks toggle value is invalid." };
        }
        if (alwaysShowActiveTasksRaw !== "true" && alwaysShowActiveTasksRaw !== "false") {
            return { error: "Always-show active tasks toggle value is invalid." };
        }
        alwaysShowActiveTasks = alwaysShowActiveTasksRaw === "true";
    }
    let showFutureTasks: boolean | undefined;
    if (showFutureTasksRaw != null && showFutureTasksRaw !== "") {
        if (showFutureTasksRaw !== "true" && showFutureTasksRaw !== "false") {
            return { error: "Show future tasks toggle value is invalid." };
        }
        showFutureTasks = showFutureTasksRaw === "true";
    }
    let futureTasksHorizonDays: number | null | undefined;
    if (futureTasksHorizonDaysRaw != null && futureTasksHorizonDaysRaw !== "") {
        if (futureTasksHorizonDaysRaw === "none") {
            futureTasksHorizonDays = null;
        } else {
            const parsed = Number(futureTasksHorizonDaysRaw);
            if (!Number.isInteger(parsed) || parsed < MIN_FUTURE_TASKS_HORIZON_DAYS || parsed > MAX_FUTURE_TASKS_HORIZON_DAYS) {
                return { error: `Future task days must be between ${MIN_FUTURE_TASKS_HORIZON_DAYS} and ${MAX_FUTURE_TASKS_HORIZON_DAYS}.` };
            }
            futureTasksHorizonDays = parsed;
        }
    }
    let showPastTasks: boolean | undefined;
    if (showPastTasksRaw != null && showPastTasksRaw !== "") {
        if (showPastTasksRaw !== "true" && showPastTasksRaw !== "false") {
            return { error: "Show past tasks toggle value is invalid." };
        }
        showPastTasks = showPastTasksRaw === "true";
    }
    let webNotificationsEnabled: boolean | undefined;
    if (webNotificationsEnabledRaw != null && webNotificationsEnabledRaw !== "") {
        if (typeof webNotificationsEnabledRaw !== "string") {
            return { error: "Web notifications toggle value is invalid." };
        }
        if (webNotificationsEnabledRaw !== "true" && webNotificationsEnabledRaw !== "false") {
            return { error: "Web notifications toggle value is invalid." };
        }
        webNotificationsEnabled = webNotificationsEnabledRaw === "true";
    }
    let defaultRequiresProofForAllTasks: boolean | undefined;
    if (defaultRequiresProofForAllTasksRaw != null && defaultRequiresProofForAllTasksRaw !== "") {
        if (typeof defaultRequiresProofForAllTasksRaw !== "string") {
            return { error: "Default proof requirement toggle value is invalid." };
        }
        if (defaultRequiresProofForAllTasksRaw !== "true" && defaultRequiresProofForAllTasksRaw !== "false") {
            return { error: "Default proof requirement toggle value is invalid." };
        }
        defaultRequiresProofForAllTasks = defaultRequiresProofForAllTasksRaw === "true";
    }
    let autoSubmitAfterProofUpload: boolean | undefined;
    if (autoSubmitAfterProofUploadRaw != null && autoSubmitAfterProofUploadRaw !== "") {
        if (typeof autoSubmitAfterProofUploadRaw !== "string") {
            return { error: "Auto-submit proof upload toggle value is invalid." };
        }
        if (autoSubmitAfterProofUploadRaw !== "true" && autoSubmitAfterProofUploadRaw !== "false") {
            return { error: "Auto-submit proof upload toggle value is invalid." };
        }
        autoSubmitAfterProofUpload = autoSubmitAfterProofUploadRaw === "true";
    }
    let timezone: string | undefined;
    if (hasTimezoneField) {
        if (typeof timezoneRaw !== "string" || timezoneRaw.trim().length === 0) {
            return { error: "Timezone value is invalid." };
        }
        const nextTimezone = timezoneRaw.trim();
        if (!isValidTimeZone(nextTimezone)) {
            return { error: "Timezone value is invalid." };
        }
        timezone = nextTimezone;
    }
    let timezoneUserSet: boolean | undefined;
    if (hasTimezoneUserSetField) {
        if (typeof timezoneUserSetRaw !== "string") {
            return { error: "Timezone selection mode is invalid." };
        }
        if (timezoneUserSetRaw !== "true" && timezoneUserSetRaw !== "false") {
            return { error: "Timezone selection mode is invalid." };
        }
        timezoneUserSet = timezoneUserSetRaw === "true";
    }
    let charityEnabled: boolean | undefined;
    if (hasCharityEnabledField) {
        if (typeof charityEnabledRaw !== "string") {
            return { error: "Charity toggle value is invalid." };
        }
        if (charityEnabledRaw !== "true" && charityEnabledRaw !== "false") {
            return { error: "Charity toggle value is invalid." };
        }
        charityEnabled = charityEnabledRaw === "true";
    }
    const selectedCharityIdInput = hasSelectedCharityField
        ? (typeof selectedCharityIdRaw === "string" ? selectedCharityIdRaw.trim() : "")
        : null;
    let selectedCharityId = selectedCharityIdInput && selectedCharityIdInput.length > 0
        ? selectedCharityIdInput
        : null;
    const currentCharityEnabled = Boolean(
        (currentProfile as { charity_enabled?: boolean } | null)?.charity_enabled
    );
    const currentSelectedCharityId = (
        (currentProfile as { selected_charity_id?: string | null } | null)?.selected_charity_id
            ?? null
    );
    let resolvedCharityEnabled = charityEnabled ?? currentCharityEnabled;
    if (!hasSelectedCharityField) {
        selectedCharityId = currentSelectedCharityId;
    }
    if (selectedCharityId === null) {
        resolvedCharityEnabled = false;
    }
    if (selectedCharityId) {
        const { data: charity } = await (supabase.from("charities") as any)
            .select("id, is_active")
            .eq("id", selectedCharityId)
            .maybeSingle();

        if (!charity || charity.is_active !== true) {
            selectedCharityId = null;
            resolvedCharityEnabled = false;
        }
    }
    if (resolvedCharityEnabled && !selectedCharityId) {
        const { data: defaultCharity } = await (supabase.from("charities") as any)
            .select("id")
            .eq("key", "charity1")
            .eq("is_active", true)
            .maybeSingle();

        if (defaultCharity?.id) {
            selectedCharityId = defaultCharity.id;
        } else {
            const { data: fallbackCharity } = await (supabase.from("charities") as any)
                .select("id")
                .eq("is_active", true)
                .order("name", { ascending: true })
                .limit(1)
                .maybeSingle();
            if (fallbackCharity?.id) {
                selectedCharityId = fallbackCharity.id;
            }
        }
    }
    if (resolvedCharityEnabled && !selectedCharityId) {
        return { error: "Charity mode requires selecting one active charity." };
    }
    if (defaultVoucherId !== user.id) {
        const { data: friendship } = await supabase
            .from("friendships")
            .select("id")
            .eq("user_id", user.id)
            .eq("friend_id", defaultVoucherId)
            .maybeSingle();

        if (!friendship) {
            return { error: "Default voucher must be one of your friends." };
        }
    }

    const profileUpdate: Record<string, unknown> = {
        default_pomo_duration_minutes: defaultPomoDurationMinutes ?? DEFAULT_POMO_DURATION_MINUTES,
        default_event_duration_minutes: defaultEventDurationMinutes ?? DEFAULT_EVENT_DURATION_MINUTES,
        default_task_deadline_time: defaultTaskDeadlineTime,
        default_failure_cost_cents: defaultFailureCostCents ?? DEFAULT_FAILURE_COST_CENTS,
        default_voucher_id: defaultVoucherId,
    };
    if (deadlineOneHourWarningEnabled !== undefined) {
        profileUpdate.deadline_one_hour_warning_enabled = deadlineOneHourWarningEnabled;
    }
    if (deadlineFinalWarningEnabled !== undefined) {
        profileUpdate.deadline_final_warning_enabled = deadlineFinalWarningEnabled;
    }
    if (deadlineDueWarningEnabled !== undefined) {
        profileUpdate.deadline_due_warning_enabled = deadlineDueWarningEnabled;
    }
    if (voucherCanViewActiveTasksEnabled !== undefined) {
        profileUpdate.voucher_can_view_active_tasks = voucherCanViewActiveTasksEnabled;
    }
    if (alwaysShowActiveTasks !== undefined) {
        profileUpdate.always_show_active_tasks = alwaysShowActiveTasks;
    }
    if (showPastTasks !== undefined) {
        profileUpdate.show_past_tasks = showPastTasks;
    }
    if (showFutureTasks !== undefined) {
        profileUpdate.show_future_tasks = showFutureTasks;
    }
    if (futureTasksHorizonDays !== undefined) {
        profileUpdate.future_tasks_horizon_days = futureTasksHorizonDays;
    }
    if (defaultRequiresProofForAllTasks !== undefined) {
        profileUpdate.default_requires_proof_for_all_tasks = defaultRequiresProofForAllTasks;
    }
    if (autoSubmitAfterProofUpload !== undefined) {
        profileUpdate.auto_submit_after_proof_upload = autoSubmitAfterProofUpload;
    }
    if (webNotificationsEnabled !== undefined) {
        profileUpdate.web_notifications_enabled = webNotificationsEnabled;
    }
    if (currency !== undefined) {
        profileUpdate.currency = currency;
    }
    if (hasTimezoneField && timezone) {
        profileUpdate.timezone = timezone;
    }
    if (hasTimezoneUserSetField && timezoneUserSet !== undefined) {
        profileUpdate.timezone_user_set = timezoneUserSet;
    }
    if (hasCharityEnabledField || hasSelectedCharityField) {
        profileUpdate.charity_enabled = resolvedCharityEnabled;
        profileUpdate.selected_charity_id = selectedCharityId;
    }

    const { error } = await (supabase.from("profiles" as any) as any)
        .update(profileUpdate as any)
        .eq("id", user.id);

    if (error) {
        return { error: error.message };
    }

    const { data: ownerTaskRows } = await (supabase.from("tasks") as any)
        .select("voucher_id")
        .eq("user_id", user.id as any)
        .in("status", ["ACTIVE", "POSTPONED", "MARKED_COMPLETE", "AWAITING_VOUCHER", "AWAITING_AI", "AWAITING_USER", "ESCALATED"] as any);

    const voucherIds = new Set<string>(
        ((ownerTaskRows as Array<{ voucher_id: string | null }> | null) || [])
            .map((row) => row.voucher_id)
            .filter((value): value is string => typeof value === "string" && value.length > 0)
    );
    for (const voucherId of voucherIds) {
        invalidatePendingVoucherRequestsCache(voucherId);
    }

    revalidatePath("/settings");
    revalidatePath("/tasks");
    revalidatePath("/ledger");
    revalidatePath("/friends");
    return { success: true };
}

export async function setDashboardTipsHidden(hidden: boolean) {
    const supabase = await createClient();
    const {
        data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
        return { error: "Not authenticated" };
    }

    const { error } = await (supabase.from("profiles" as any) as any)
        .update({ hide_tips: hidden } as any)
        .eq("id", user.id as any);

    if (error) {
        return { error: error.message };
    }

    revalidatePath("/tasks");
    revalidatePath("/settings");
    return { success: true };
}

export async function updateUsername(formData: FormData) {
    const supabase = await createClient();
    const username = formData.get("username") as string;

    const parsedUsername = usernameSchema.safeParse(username);
    if (!parsedUsername.success) {
        return { error: parsedUsername.error.issues[0].message };
    }

    const {
        data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
        return { error: "Not authenticated" };
    }

    const { data: existing } = await supabase
        .from("profiles")
        .select("id")
        .eq("username", username)
        .neq("id", user.id)
        .single();

    if (existing) {
        return { error: "Username already taken" };
    }

    const { error } = await (supabase.from("profiles" as any) as any)
        .update({ username } as any)
        .eq("id", user.id as any);

    if (error) {
        return { error: error.message };
    }

    revalidatePath("/settings");
    revalidatePath("/tasks");
    return { success: true };
}
