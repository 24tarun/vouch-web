"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
    Ban,
    BarChart3,
    Bot,
    CalendarDays,
    HeartHandshake,
    ShieldAlert,
    SlidersHorizontal,
    UsersRound,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { GlassToggle } from "@/components/GlassToggle";
import {
    clampHorizonDays,
    DEFAULT_FUTURE_TASKS_HORIZON_DAYS,
    MAX_FUTURE_TASKS_HORIZON_DAYS,
    MIN_FUTURE_TASKS_HORIZON_DAYS,
} from "@/lib/future-task-visibility";
import { deleteAccount, getActiveVoucherTasks, updateUserDefaults, updateUsername } from "@/actions/auth";
import { exportUserData } from "@/actions/export";
import {
    searchUsersForFriendship,
    setAiAsFriendEnabled,
    type BlockedUserOption,
    type IncomingFriendRequest,
    type OutgoingFriendRequest,
    type SearchCandidate,
} from "@/actions/friends";
import {
    listGoogleCalendarsForSettings,
    type GoogleCalendarIntegrationState,
} from "@/actions/google-calendar";
import { deleteSubscription, saveSubscription, sendTestPushNotification } from "@/actions/push";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { SignOutMenuForm } from "@/components/SignOutMenuForm";
import { HardRefreshButton } from "@/components/HardRefreshButton";
import type { Charity, FriendProfile, Profile } from "@/lib/types";
import {
    getFailureCostBounds,
    getCurrencySymbol,
    normalizeCurrency,
    SUPPORTED_CURRENCIES,
    type SupportedCurrency,
} from "@/lib/currency";
import {
    DEFAULT_EVENT_DURATION_MINUTES,
    DEFAULT_FAILURE_COST_CENTS,
    DEFAULT_POMO_DURATION_MINUTES,
    MAX_POMO_DURATION_MINUTES,
} from "@/lib/constants";
import { AI_VOUCHER_DISPLAY_NAME, AI_PROFILE_ID } from "@/lib/ai-voucher/constants";
import { normalizePomoDurationMinutes } from "@/lib/pomodoro";
import { formatTimeZoneLabel, getTimeZoneOptions } from "@/lib/timezones";
import { DeleteAccountModal } from "@/app/(app)/settings/settings/sections/delete-account-modal";
import { ApiKeySection } from "@/app/(app)/settings/settings/sections/api-key-section";
import type { IntegrationApiKeySummary } from "@/actions/integration-api-keys";
import { useSettingsRelationships } from "@/app/(app)/settings/settings/hooks/use-settings-relationships";
import { useSettingsGoogleCalendar } from "@/app/(app)/settings/settings/hooks/use-settings-google-calendar";
import {
    buildDefaultsFormData,
    clampFailureCostToCurrencyBounds,
    validateDefaultsState,
} from "@/app/(app)/settings/settings/utils/defaults";
import {
    isLikelyValidVapidPublicKey,
    normalizeVapidPublicKey,
    urlBase64ToUint8Array,
} from "@/app/(app)/settings/settings/utils/push";

const VAPID_PUBLIC_KEY = normalizeVapidPublicKey(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || "");

const SETTINGS_SECTION_CLASS = "space-y-5 border-b border-slate-800/80 pb-8";

function SettingsSectionHeading({
    icon: Icon,
    children,
    tone = "default",
}: {
    icon: LucideIcon;
    children: ReactNode;
    tone?: "default" | "danger";
}) {
    return (
        <div className="flex items-center gap-3">
            <span
                className={
                    tone === "danger"
                        ? "flex h-8 w-8 items-center justify-center text-red-300"
                        : "flex h-8 w-8 items-center justify-center text-slate-400"
                }
            >
                <Icon className="h-4 w-4" />
            </span>
            <h2 className={tone === "danger" ? "text-lg font-semibold text-red-200" : "text-lg font-semibold text-white"}>
                {children}
            </h2>
        </div>
    );
}

interface SettingsClientProps {
    profile: Profile;
    friends: FriendProfile[];
    googleCalendarIntegration: GoogleCalendarIntegrationState;
    apiKeySummary: IntegrationApiKeySummary | null;
    charities: Charity[];
    stats: {
        activeTasks: number;
        focusedHours: number;
        focusedMinutes: number;
        pendingVouches: number;
        accepted: number;
        missed: number;
        surrendered: number;
        denied: number;
    };
}

type VoucherConflictTask = {
    id: string;
    title: string;
    ownerUsername: string;
};

export default function SettingsClient({
    profile,
    friends: initialFriends,
    googleCalendarIntegration,
    apiKeySummary,
    charities,
    stats,
}: SettingsClientProps) {
    const initialCurrency = normalizeCurrency(profile.currency);
    const initialFailureCostBounds = getFailureCostBounds(initialCurrency);
    const initialFailureCostMajorRaw = (profile.default_failure_cost_cents ?? DEFAULT_FAILURE_COST_CENTS) / 100;
    const initialFailureCostMajorClamped = Math.min(
        initialFailureCostBounds.maxMajor,
        Math.max(initialFailureCostBounds.minMajor, initialFailureCostMajorRaw)
    );

    const [friends, setFriends] = useState<FriendProfile[]>(initialFriends);
    const [relationshipFriends, setRelationshipFriends] = useState<Array<IncomingFriendRequest["sender"]>>([]);
    const [incomingRequests, setIncomingRequests] = useState<IncomingFriendRequest[]>([]);
    const [outgoingRequests, setOutgoingRequests] = useState<OutgoingFriendRequest[]>([]);
    const [relationshipsLoading, setRelationshipsLoading] = useState(false);
    const [relationshipsError, setRelationshipsError] = useState<string | null>(null);
    const [relationshipSuccess, setRelationshipSuccess] = useState<string | null>(null);
    const [relationshipInFlight, setRelationshipInFlight] = useState<Record<string, string | null>>({});
    const [friendSearchQuery, setFriendSearchQuery] = useState("");
    const [friendSearchResults, setFriendSearchResults] = useState<SearchCandidate[]>([]);
    const [friendSearchLoading, setFriendSearchLoading] = useState(false);
    const [friendSearchError, setFriendSearchError] = useState<string | null>(null);
    const [blockedUsers, setBlockedUsers] = useState<BlockedUserOption[]>([]);
    const [blockedUsersLoading, setBlockedUsersLoading] = useState(false);
    const [blockedUsersError, setBlockedUsersError] = useState<string | null>(null);
    const [unblockingUserId, setUnblockingUserId] = useState<string | null>(null);
    const [aiFriendEnabled, setAiFriendEnabled] = useState(profile.ai_friend_opt_in ?? false);
    const [isAiFriendLoading, setIsAiFriendLoading] = useState(false);
    const [aiFriendError, setAiFriendError] = useState<string | null>(null);
    const [aiFriendSuccess, setAiFriendSuccess] = useState<string | null>(null);

    const [username, setUsername] = useState(profile.username);
    const [isUsernameLoading, setIsUsernameLoading] = useState(false);
    const [usernameError, setUsernameError] = useState<string | null>(null);
    const [usernameSuccess, setUsernameSuccess] = useState(false);

    const [defaultPomoDurationMinutes, setDefaultPomoDurationMinutes] = useState(
        String(
            normalizePomoDurationMinutes(
                profile.default_pomo_duration_minutes,
                DEFAULT_POMO_DURATION_MINUTES
            )
        )
    );
    const [defaultEventDurationMinutes, setDefaultEventDurationMinutes] = useState(
        String(profile.default_event_duration_minutes ?? DEFAULT_EVENT_DURATION_MINUTES)
    );
    const [defaultTaskDeadlineTime, setDefaultTaskDeadlineTime] = useState(
        profile.default_task_deadline_time ?? "23:00"
    );
    const [defaultFailureCostEuros, setDefaultFailureCostEuros] = useState(
        initialFailureCostBounds.step < 1
            ? initialFailureCostMajorClamped.toFixed(2)
            : Math.round(initialFailureCostMajorClamped).toString()
    );
    const [defaultVoucherId, setDefaultVoucherId] = useState<string | null>(
        profile.default_voucher_id ?? profile.id
    );
    const [deadlineOneHourWarningEnabled, setDeadlineOneHourWarningEnabled] = useState(
        profile.deadline_one_hour_warning_enabled ?? true
    );
    const [deadlineFinalWarningEnabled, setDeadlineFinalWarningEnabled] = useState(
        profile.deadline_final_warning_enabled ?? true
    );
    const [deadlineDueWarningEnabled, setDeadlineDueWarningEnabled] = useState(
        profile.deadline_due_warning_enabled ?? true
    );
    const [voucherCanViewActiveTasksEnabled, setVoucherCanViewActiveTasksEnabled] = useState(
        profile.voucher_can_view_active_tasks ?? false
    );
    const [alwaysShowActiveTasks, setAlwaysShowActiveTasks] = useState(
        profile.always_show_active_tasks ?? false
    );
    const [showPastTasks, setShowPastTasks] = useState(
        profile.show_past_tasks ?? true
    );
    const [showFutureTasks, setShowFutureTasks] = useState(
        profile.show_future_tasks ?? true
    );
    const [futureTasksHorizonDays, setFutureTasksHorizonDays] = useState<number | null>(
        profile.future_tasks_horizon_days ?? null
    );
    const [futureTasksHorizonDraft, setFutureTasksHorizonDraft] = useState<string | null>(null);
    const [defaultRequiresProofForAllTasks, setDefaultRequiresProofForAllTasks] = useState(
        profile.default_requires_proof_for_all_tasks ?? false
    );
    const [autoSubmitAfterProofUpload, setAutoSubmitAfterProofUpload] = useState(
        profile.auto_submit_after_proof_upload ?? true
    );
    const [webNotificationsEnabled, setWebNotificationsEnabled] = useState(
        profile.web_notifications_enabled ?? false
    );
    const [isWebNotificationsLoading, setIsWebNotificationsLoading] = useState(false);
    const [webNotificationsError, setWebNotificationsError] = useState<string | null>(null);
    const [isTestPushLoading, setIsTestPushLoading] = useState(false);
    const [testPushStatusMessage, setTestPushStatusMessage] = useState<string | null>(null);
    const [testPushStatusKind, setTestPushStatusKind] = useState<"success" | "error" | null>(null);
    const [currency, setCurrency] = useState<SupportedCurrency>(initialCurrency);
    const [timeZone, setTimeZone] = useState(profile.timezone || "UTC");
    const [timeZoneUserSet, setTimeZoneUserSet] = useState(profile.timezone_user_set ?? false);
    const [charityEnabled, setCharityEnabled] = useState(profile.charity_enabled ?? false);
    const [selectedCharityId, setSelectedCharityId] = useState(profile.selected_charity_id ?? "");
    const [isDefaultsLoading, setIsDefaultsLoading] = useState(false);
    const [defaultsError, setDefaultsError] = useState<string | null>(null);
    const [defaultsSuccess, setDefaultsSuccess] = useState(false);
    const [isDeletingAccount, setIsDeletingAccount] = useState(false);
    const [deleteAccountError, setDeleteAccountError] = useState<string | null>(null);
    const [deleteAccountSuccess, setDeleteAccountSuccess] = useState(false);
    const [isExporting, setIsExporting] = useState(false);
    const [exportError, setExportError] = useState<string | null>(null);
    const [showDeleteModal, setShowDeleteModal] = useState(false);
    const [voucherConflicts, setVoucherConflicts] = useState<VoucherConflictTask[]>([]);
    const [isCheckingVoucherConflicts, setIsCheckingVoucherConflicts] = useState(false);
    const [googleConnected, setGoogleConnected] = useState(googleCalendarIntegration.connected);
    const [googleSyncAppToGoogleEnabled, setGoogleSyncAppToGoogleEnabled] = useState(
        googleCalendarIntegration.syncAppToGoogleEnabled
    );
    const [googleAccountEmail, setGoogleAccountEmail] = useState<string | null>(googleCalendarIntegration.accountEmail);
    const [googleSelectedCalendarId, setGoogleSelectedCalendarId] = useState<string>(
        googleCalendarIntegration.selectedCalendarId ?? ""
    );
    const [googleSelectedCalendarSummary, setGoogleSelectedCalendarSummary] = useState<string | null>(
        googleCalendarIntegration.selectedCalendarSummary
    );
    const [googleLastError, setGoogleLastError] = useState<string | null>(googleCalendarIntegration.lastError);
    const [googleCalendars, setGoogleCalendars] = useState<Array<{ id: string; summary: string; primary?: boolean }>>([]);
    const [isGoogleCalendarsLoading, setIsGoogleCalendarsLoading] = useState(false);
    const [isGoogleActionLoading, setIsGoogleActionLoading] = useState(false);
    const [googleActionSuccess, setGoogleActionSuccess] = useState<string | null>(null);
    const hasMountedRef = useRef(false);
    const lastSavedDefaultsSnapshotRef = useRef<string | null>(null);
    const saveRequestIdRef = useRef(0);
    const hasValidDefaultVoucher =
        !!defaultVoucherId &&
        (defaultVoucherId === profile.id || friends.some((friend) => friend.id === defaultVoucherId));
    const effectiveDefaultVoucherId = hasValidDefaultVoucher ? (defaultVoucherId as string) : profile.id;
    const currencySymbol = getCurrencySymbol(currency);
    const failureCostBounds = getFailureCostBounds(currency);
    const [pushApiSupported, setPushApiSupported] = useState(false);
    useEffect(() => {
        setPushApiSupported(
            "serviceWorker" in navigator &&
            "PushManager" in window &&
            "Notification" in window
        );
    }, []);
    const canEnableWebNotifications = VAPID_PUBLIC_KEY.length > 0 && pushApiSupported;
    const deviceTimeZone = useMemo(
        () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        []
    );
    const timeZoneOptions = useMemo(() => {
        const options = getTimeZoneOptions();
        return options.includes(timeZone) ? options : [timeZone, ...options];
    }, [timeZone]);
    const selectedCharity = useMemo(
        () => charities.find((charity) => charity.id === selectedCharityId) ?? null,
        [charities, selectedCharityId]
    );
    const defaultCharityId = useMemo(() => {
        const donateToDeveloper = charities.find(
            (charity) => charity.key === "charity1" && charity.is_active
        );
        if (donateToDeveloper) {
            return donateToDeveloper.id;
        }
        const firstActiveCharity = charities.find((charity) => charity.is_active);
        return firstActiveCharity?.id ?? "";
    }, [charities]);
    const defaultsSnapshot = useMemo(
        () =>
            JSON.stringify({
                defaultPomoDurationMinutes,
                defaultEventDurationMinutes,
                defaultTaskDeadlineTime,
                defaultFailureCostEuros,
                effectiveDefaultVoucherId,
                deadlineOneHourWarningEnabled,
                deadlineFinalWarningEnabled,
                deadlineDueWarningEnabled,
                voucherCanViewActiveTasksEnabled,
                alwaysShowActiveTasks,
                showFutureTasks,
                futureTasksHorizonDays,
                showPastTasks,
                defaultRequiresProofForAllTasks,
                autoSubmitAfterProofUpload,
                webNotificationsEnabled,
                currency,
                timeZone,
                timeZoneUserSet,
                charityEnabled,
                selectedCharityId,
            }),
        [
            defaultPomoDurationMinutes,
            defaultEventDurationMinutes,
            defaultTaskDeadlineTime,
            defaultFailureCostEuros,
            effectiveDefaultVoucherId,
            deadlineOneHourWarningEnabled,
            deadlineFinalWarningEnabled,
            deadlineDueWarningEnabled,
            voucherCanViewActiveTasksEnabled,
            alwaysShowActiveTasks,
            showFutureTasks,
            futureTasksHorizonDays,
            showPastTasks,
            defaultRequiresProofForAllTasks,
            autoSubmitAfterProofUpload,
            webNotificationsEnabled,
            currency,
            timeZone,
            timeZoneUserSet,
            charityEnabled,
            selectedCharityId,
        ]
    );

    const {
        refreshRelationshipsAndSearch,
        handleSendFriendRequest,
        handleAcceptFriendRequest,
        handleRejectFriendRequest,
        handleWithdrawFriendRequest,
        handleRemoveFriend,
        handleBlockRelationshipUser,
        handleUnblockUser,
    } = useSettingsRelationships({
        profile,
        defaultVoucherId,
        friendSearchQuery,
        setDefaultVoucherId,
        setFriends,
        setRelationshipFriends,
        setIncomingRequests,
        setOutgoingRequests,
        setRelationshipsLoading,
        setRelationshipsError,
        setRelationshipSuccess,
        setRelationshipInFlight,
        setFriendSearchResults,
        setFriendSearchError,
        setBlockedUsers,
        setBlockedUsersLoading,
        setBlockedUsersError,
        setUnblockingUserId,
    });

    async function handleAiFriendToggle(nextEnabled: boolean) {
        if (isAiFriendLoading) return;

        const previousEnabled = aiFriendEnabled;
        setAiFriendEnabled(nextEnabled);
        setIsAiFriendLoading(true);
        setAiFriendError(null);
        setAiFriendSuccess(null);

        try {
            const result = await setAiAsFriendEnabled(nextEnabled);

            if (result.error) {
                setAiFriendEnabled(previousEnabled);
                setAiFriendError(result.error);
                return;
            }

            const resolvedEnabled = result.enabled ?? nextEnabled;
            setAiFriendEnabled(resolvedEnabled);
            if (!resolvedEnabled && defaultVoucherId === AI_PROFILE_ID) {
                setDefaultVoucherId(profile.id);
            }
            setAiFriendSuccess(
                resolvedEnabled
                    ? `${AI_VOUCHER_DISPLAY_NAME} added as a friend.`
                    : `${AI_VOUCHER_DISPLAY_NAME} removed from your friends.`
            );
            await refreshRelationshipsAndSearch();
        } catch (error) {
            console.error(error);
            setAiFriendEnabled(previousEnabled);
            setAiFriendError("Failed to update AI friend setting.");
        } finally {
            setIsAiFriendLoading(false);
        }
    }

    async function handleUsernameSubmit(e: React.FormEvent) {
        e.preventDefault();
        setIsUsernameLoading(true);
        setUsernameError(null);
        setUsernameSuccess(false);

        const formData = new FormData();
        formData.append("username", username);

        const result = await updateUsername(formData);

        if (result.error) {
            setUsernameError(result.error);
        } else {
            setUsernameSuccess(true);
        }

        setIsUsernameLoading(false);
    }

    function handleCurrencyChange(value: string) {
        const nextCurrency = normalizeCurrency(value);
        setCurrency(nextCurrency);
        setDefaultFailureCostEuros((prev) =>
            clampFailureCostToCurrencyBounds(prev, nextCurrency)
        );
    }

    function handleTimeZoneChange(value: string) {
        setTimeZone(value);
        setTimeZoneUserSet(true);
    }

    function handleCharityToggle(nextEnabled: boolean) {
        setCharityEnabled(nextEnabled);
        if (!nextEnabled) {
            setSelectedCharityId("");
            return;
        }
        if (!selectedCharityId || !selectedCharity || !selectedCharity.is_active) {
            setSelectedCharityId(defaultCharityId);
        }
    }

    function handleCharitySelect(value: string) {
        setSelectedCharityId(value);
        if (!charityEnabled) {
            setCharityEnabled(true);
        }
    }

    async function handleWebNotificationsToggle(nextEnabled: boolean) {
        if (isWebNotificationsLoading) return;

        setIsWebNotificationsLoading(true);
        setWebNotificationsError(null);

        try {
            if (!nextEnabled) {
                if (pushApiSupported) {
                    const registration = await navigator.serviceWorker.ready;
                    const existingSubscription = await registration.pushManager.getSubscription();
                    if (existingSubscription) {
                        const serialized = JSON.parse(JSON.stringify(existingSubscription));
                        await deleteSubscription(serialized);
                        await existingSubscription.unsubscribe();
                    }
                }
                setWebNotificationsEnabled(false);
                return;
            }

            if (!VAPID_PUBLIC_KEY) {
                setWebNotificationsError("Push is not configured. Missing NEXT_PUBLIC_VAPID_PUBLIC_KEY.");
                return;
            }

            if (!pushApiSupported) {
                setWebNotificationsError("This browser does not support Web Push in the current mode.");
                return;
            }

            const permission = await Notification.requestPermission();
            if (permission !== "granted") {
                setWebNotificationsError(
                    permission === "denied"
                        ? "Notification permission denied. Enable notifications in browser settings."
                        : "Notification permission request was dismissed."
                );
                return;
            }

            const registration = await navigator.serviceWorker.ready;
            const existing = await registration.pushManager.getSubscription();
            if (existing) {
                await existing.unsubscribe();
            }
            let applicationServerKey: Uint8Array;
            try {
                applicationServerKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
            } catch {
                setWebNotificationsError(
                    "NEXT_PUBLIC_VAPID_PUBLIC_KEY is malformed. Regenerate VAPID keys and redeploy."
                );
                return;
            }
            if (!isLikelyValidVapidPublicKey(applicationServerKey)) {
                setWebNotificationsError(
                    "NEXT_PUBLIC_VAPID_PUBLIC_KEY is invalid (expected a 65-byte uncompressed key)."
                );
                return;
            }

            const subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: applicationServerKey as BufferSource,
            });

            const serialized = JSON.parse(JSON.stringify(subscription));
            const result = await saveSubscription(serialized);
            if (!result.success) {
                setWebNotificationsError(result.error ?? "Could not save push subscription.");
                return;
            }

            setWebNotificationsEnabled(true);
        } catch (error) {
            console.error(error);
            if (error instanceof DOMException && error.name === "AbortError") {
                setWebNotificationsError(
                    "Push registration failed. Check VAPID key pair/environment variables and browser push service availability."
                );
                return;
            }
            setWebNotificationsError(
                error instanceof Error && error.message
                    ? error.message
                    : "Could not update web push notification setting."
            );
        } finally {
            setIsWebNotificationsLoading(false);
        }
    }

    async function handleSendTestPush() {
        if (isTestPushLoading) return;

        setIsTestPushLoading(true);
        setTestPushStatusMessage(null);
        setTestPushStatusKind(null);

        try {
            const result = await sendTestPushNotification();
            if (!result.success) {
                setTestPushStatusKind("error");
                setTestPushStatusMessage(result.error ?? "Could not send test notification.");
                return;
            }

            setTestPushStatusKind("success");
            setTestPushStatusMessage("Test notification sent.");
        } catch (error) {
            console.error(error);
            setTestPushStatusKind("error");
            setTestPushStatusMessage(
                error instanceof Error && error.message
                    ? error.message
                    : "Could not send test notification."
            );
        } finally {
            setIsTestPushLoading(false);
        }
    }

    useEffect(() => {
        if (timeZoneUserSet) return;
        if (!deviceTimeZone || deviceTimeZone === timeZone) return;
        if (!timeZoneOptions.includes(deviceTimeZone)) return;
        setTimeZone(deviceTimeZone);
    }, [deviceTimeZone, timeZone, timeZoneOptions, timeZoneUserSet]);

    useEffect(() => {
        if (!charityEnabled) return;
        if (!selectedCharityId || !selectedCharity || !selectedCharity.is_active) {
            if (defaultCharityId) {
                setSelectedCharityId(defaultCharityId);
            }
        }
    }, [charityEnabled, defaultCharityId, selectedCharity, selectedCharityId]);

    useEffect(() => {
        if (!hasMountedRef.current) {
            hasMountedRef.current = true;
            lastSavedDefaultsSnapshotRef.current = defaultsSnapshot;
            return;
        }

        if (lastSavedDefaultsSnapshotRef.current === defaultsSnapshot) {
            return;
        }

        const requestId = saveRequestIdRef.current + 1;
        saveRequestIdRef.current = requestId;

        const validationError = validateDefaultsState({
            defaultPomoDurationMinutes,
            defaultEventDurationMinutes,
            defaultTaskDeadlineTime,
            defaultFailureCostEuros,
            currency,
            currencySymbol,
            timeZone,
            timeZoneOptions,
            charityEnabled,
            selectedCharityId,
            selectedCharity,
        });
        if (validationError) {
            setDefaultsError(validationError);
            setDefaultsSuccess(false);
            setIsDefaultsLoading(false);
            return;
        }

        setDefaultsError(null);
        setDefaultsSuccess(false);
        setIsDefaultsLoading(true);

        const debounceTimer = window.setTimeout(async () => {
            const result = await updateUserDefaults(
                buildDefaultsFormData({
                    defaultPomoDurationMinutes,
                    defaultEventDurationMinutes,
                    defaultTaskDeadlineTime,
                    defaultFailureCostEuros,
                    effectiveDefaultVoucherId,
                    deadlineOneHourWarningEnabled,
                    deadlineFinalWarningEnabled,
                    deadlineDueWarningEnabled,
                    voucherCanViewActiveTasksEnabled,
                    alwaysShowActiveTasks,
                    showFutureTasks,
                    futureTasksHorizonDays,
                    showPastTasks,
                    defaultRequiresProofForAllTasks,
                    autoSubmitAfterProofUpload,
                    webNotificationsEnabled,
                    currency,
                    timeZone,
                    timeZoneUserSet,
                    charityEnabled,
                    selectedCharityId,
                })
            );

            if (requestId !== saveRequestIdRef.current) {
                return;
            }

            if (result.error) {
                setDefaultsError(result.error);
                setDefaultsSuccess(false);
            } else {
                lastSavedDefaultsSnapshotRef.current = defaultsSnapshot;
                setDefaultsError(null);
                setDefaultsSuccess(true);
                window.setTimeout(() => {
                    if (requestId === saveRequestIdRef.current) {
                        setDefaultsSuccess(false);
                    }
                }, 1500);
            }

            setIsDefaultsLoading(false);
        }, 600);

        return () => {
            window.clearTimeout(debounceTimer);
        };
    }, [
        defaultsSnapshot,
    ]);

    useEffect(() => {
        setBlockedUsersLoading(true);
        void refreshRelationshipsAndSearch();
    }, []);

    useEffect(() => {
        const search = friendSearchQuery.trim();
        if (!search) {
            setFriendSearchLoading(false);
            setFriendSearchError(null);
            setFriendSearchResults([]);
            return;
        }

        setFriendSearchLoading(true);
        setFriendSearchError(null);
        const timer = window.setTimeout(async () => {
            const result = await searchUsersForFriendship(search);
            if (result.error) {
                setFriendSearchResults([]);
                setFriendSearchError(result.error);
            } else {
                setFriendSearchResults(result.candidates);
                setFriendSearchError(null);
            }
            setFriendSearchLoading(false);
        }, 250);

        return () => {
            window.clearTimeout(timer);
        };
    }, [friendSearchQuery]);

    useEffect(() => {
        if (!googleConnected) return;
        setIsGoogleCalendarsLoading(true);
        listGoogleCalendarsForSettings()
            .then((result) => {
                if (result.error) {
                    setGoogleCalendars([]);
                    setGoogleLastError(result.error);
                    return;
                }
                setGoogleCalendars(result.calendars || []);
                setGoogleLastError(null);
            })
            .catch((error) => {
                console.error(error);
                setGoogleLastError("Could not load Google calendars.");
            })
            .finally(() => {
                setIsGoogleCalendarsLoading(false);
            });
    }, [googleConnected]);

    const {
        handleGoogleConnectionToggle,
        handleGoogleRefreshCalendars,
        handleGoogleCalendarSelection,
        handleGoogleAppToGoogleToggle,
    } = useSettingsGoogleCalendar({
        googleConnected,
        isGoogleActionLoading,
        googleCalendars,
        setGoogleConnected,
        setGoogleSyncAppToGoogleEnabled,
        setGoogleAccountEmail,
        setGoogleSelectedCalendarId,
        setGoogleSelectedCalendarSummary,
        setGoogleCalendars,
        setGoogleLastError,
        setGoogleActionSuccess,
        setIsGoogleActionLoading,
    });

    async function handleExportData() {
        if (isExporting) return;
        setIsExporting(true);
        setExportError(null);
        try {
            const result = await exportUserData();
            if ("error" in result) {
                setExportError(result.error);
                return;
            }
            const json = JSON.stringify(result.data, null, 2);
            const blob = new Blob([json], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `vouch-data-export-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
        } catch {
            setExportError("Export failed. Please try again.");
        } finally {
            setIsExporting(false);
        }
    }

    async function performAccountDeletion() {
        if (isDeletingAccount || deleteAccountSuccess) return;

        setIsDeletingAccount(true);
        setDeleteAccountError(null);

        try {
            const result = await deleteAccount();
            if ("error" in result) {
                setDeleteAccountError(result.error);
                setIsDeletingAccount(false);
                return;
            }

            setDeleteAccountSuccess(true);
            setIsDeletingAccount(false);
            window.setTimeout(() => {
                window.location.href = "https://tas.tarunh.com";
            }, 3000);
        } catch (error) {
            console.error(error);
            setDeleteAccountError("Failed to delete account.");
            setIsDeletingAccount(false);
        }
    }

    async function handleDeleteAccount() {
        if (isDeletingAccount || deleteAccountSuccess || isCheckingVoucherConflicts) return;

        setIsCheckingVoucherConflicts(true);
        setDeleteAccountError(null);

        try {
            const result = await getActiveVoucherTasks();
            if ("error" in result) {
                setDeleteAccountError(result.error);
                return;
            }

            setVoucherConflicts(result.tasks);
            setShowDeleteModal(true);
        } catch (error) {
            console.error(error);
            setDeleteAccountError("Failed to check active voucher tasks.");
        } finally {
            setIsCheckingVoucherConflicts(false);
        }
    }

    async function handleDeleteAccountConfirm() {
        if (isDeletingAccount || deleteAccountSuccess) return;
        setShowDeleteModal(false);
        await performAccountDeletion();
    }

    return (
        <div className="mx-auto max-w-6xl space-y-6 px-4 pb-20 sm:px-6 lg:px-8">
            <div className="flex items-center justify-between gap-3">
                <h1 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">Settings</h1>
                <div className="flex items-center gap-2">
                    <HardRefreshButton />
                    <SignOutMenuForm variant="nav" />
                </div>
            </div>

            <nav aria-label="Settings sections" className="flex gap-2 overflow-x-auto pb-1 no-scrollbar">
                {[
                    ["#friends", "Friends"],
                    ["#defaults", "Preferences"],
                    ["#integrations", "Integrations"],
                    ["#api", "API"],
                    ["#account", "Account"],
                ].map(([href, label]) => (
                    <a
                        key={href}
                        href={href}
                        className="shrink-0 rounded-full border border-slate-800 bg-slate-950/40 px-3 py-1.5 text-xs font-medium text-slate-400 transition-colors hover:border-slate-700 hover:text-white"
                    >
                        {label}
                    </a>
                ))}
            </nav>

            <section className={SETTINGS_SECTION_CLASS}>
                <SettingsSectionHeading icon={BarChart3}>Overview</SettingsSectionHeading>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                    <div className="py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Active</p>
                        <p className="mt-1 text-2xl font-semibold tabular-nums text-blue-400">{stats.activeTasks}</p>
                    </div>
                    <div className="py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Time Focused</p>
                        <p className="mt-1 whitespace-nowrap text-xl font-semibold tabular-nums text-cyan-400">{stats.focusedHours}<span className="ml-0.5 text-xs text-slate-500">h</span> {stats.focusedMinutes}<span className="ml-0.5 text-xs text-slate-500">m</span></p>
                    </div>
                    <div className="py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Pending Vouches</p>
                        <p className="mt-1 text-2xl font-semibold tabular-nums text-purple-400">{stats.pendingVouches}</p>
                    </div>
                    <div className="py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Accepted</p>
                        <p className="mt-1 text-2xl font-semibold tabular-nums text-lime-300">{stats.accepted}</p>
                    </div>
                    <div className="py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Missed</p>
                        <p className="mt-1 text-2xl font-semibold tabular-nums text-red-400">{stats.missed}</p>
                    </div>
                    <div className="py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Surrendered</p>
                        <p className="mt-1 text-2xl font-semibold tabular-nums text-red-400">{stats.surrendered}</p>
                    </div>
                    <div className="py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Denied</p>
                        <p className="mt-1 text-2xl font-semibold tabular-nums text-red-400">{stats.denied}</p>
                    </div>
                </div>
            </section>
            <section id="friends" className={`${SETTINGS_SECTION_CLASS} scroll-mt-24`}>
                <SettingsSectionHeading icon={UsersRound}>Friends</SettingsSectionHeading>
                <div className="space-y-3">
                    <Input
                        id="friendSearch"
                        type="text"
                        placeholder="Search friends with their email or username"
                        value={friendSearchQuery}
                        onChange={(e) => setFriendSearchQuery(e.target.value)}
                        className="h-11 rounded-xl border-slate-800 bg-slate-950/50 text-white"
                    />
                </div>

                {relationshipsError && <p className="text-sm text-red-400">{relationshipsError}</p>}
                {blockedUsersError && <p className="text-sm text-red-400">{blockedUsersError}</p>}
                {relationshipSuccess && <p className="text-sm text-green-400">{relationshipSuccess}</p>}

                {friendSearchQuery.trim().length > 0 ? (
                    <div className="space-y-2">
                        {friendSearchLoading ? (
                            <p className="text-sm text-slate-400">Searching...</p>
                        ) : friendSearchError ? (
                            <p className="text-sm text-red-400">{friendSearchError}</p>
                        ) : friendSearchResults.length === 0 ? (
                            <p className="text-sm text-slate-500">No matching users found.</p>
                        ) : (
                            friendSearchResults.map((candidate) => {
                                const sendKey = `send:${candidate.id}`;
                                const blockKey = `search:${candidate.id}:block`;
                                const isSending = relationshipInFlight[sendKey] === "send";
                                const isBlocking = relationshipInFlight[blockKey] === "block";

                                return (
                                    <div
                                        key={candidate.id}
                                        className="flex flex-col gap-3 border-b border-slate-800/80 py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between"
                                    >
                                        <div className="flex items-center gap-3 min-w-0">
                                            <Avatar className="h-10 w-10 border border-slate-700 bg-slate-900">
                                                <AvatarFallback className="bg-slate-900 text-[11px] font-semibold text-slate-300">
                                                    {candidate.username?.slice(0, 2).toUpperCase() || "??"}
                                                </AvatarFallback>
                                            </Avatar>
                                            <div className="min-w-0">
                                                <p className="text-sm font-semibold text-white truncate">{candidate.username}</p>
                                                <p className="text-xs text-slate-400 truncate">{candidate.email}</p>
                                            </div>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                                            {candidate.incoming_request_pending ? (
                                                <span className="text-xs text-amber-300">Requested you</span>
                                            ) : candidate.outgoing_request_pending ? (
                                                <span className="text-xs text-slate-400">Requested</span>
                                            ) : (
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    onClick={() => void handleSendFriendRequest(candidate)}
                                                    disabled={isSending || isBlocking}
                                                    className="bg-slate-100 text-slate-950 hover:bg-white font-semibold"
                                                >
                                                    {isSending ? "Sending..." : "Add Friend"}
                                                </Button>
                                            )}
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="sm"
                                                onClick={() => void handleBlockRelationshipUser(candidate, blockKey)}
                                                disabled={isSending || isBlocking}
                                                className="text-red-300 hover:text-red-200 hover:bg-red-500/10"
                                            >
                                                {isBlocking ? "Blocking..." : "Block"}
                                            </Button>
                                        </div>
                                    </div>
                                );
                            })
                        )}
                    </div>
                ) : relationshipsLoading ? (
                    <div className="space-y-2" aria-label="Loading friends">
                        <div className="h-14 animate-pulse rounded-xl bg-slate-900/70" />
                        <div className="h-14 animate-pulse rounded-xl bg-slate-900/70" />
                    </div>
                ) : (
                    <div className="space-y-3">
                        {incomingRequests.map((request) => {
                            const acceptKey = `request:${request.id}:accept`;
                            const rejectKey = `request:${request.id}:reject`;
                            const blockKey = `request:${request.id}:block`;
                            const busy = Boolean(
                                relationshipInFlight[acceptKey] ||
                                relationshipInFlight[rejectKey] ||
                                relationshipInFlight[blockKey]
                            );
                            return (
                                <div
                                    key={request.id}
                                    className="flex flex-col gap-3 border-b border-slate-800/80 py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between"
                                >
                                    <div className="flex items-center gap-3 min-w-0">
                                        <Avatar className="h-10 w-10 border border-slate-700 bg-slate-900">
                                            <AvatarFallback className="bg-slate-900 text-[11px] font-semibold text-slate-300">
                                                {request.sender.initial}
                                            </AvatarFallback>
                                        </Avatar>
                                        <div className="min-w-0">
                                            <p className="text-sm font-semibold text-white truncate">{request.sender.username}</p>
                                            <p className="text-xs text-slate-400 truncate">{request.sender.email}</p>
                                        </div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                                        <Button
                                            type="button"
                                            size="sm"
                                            onClick={() => void handleAcceptFriendRequest(request)}
                                            disabled={busy}
                                            className="bg-emerald-700 text-white hover:bg-emerald-600"
                                        >
                                            {relationshipInFlight[acceptKey] === "accept" ? "Accepting..." : "Accept"}
                                        </Button>
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => void handleRejectFriendRequest(request)}
                                            disabled={busy}
                                            className="text-amber-300 hover:text-amber-200 hover:bg-amber-500/10"
                                        >
                                            {relationshipInFlight[rejectKey] === "reject" ? "Rejecting..." : "Reject"}
                                        </Button>
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => void handleBlockRelationshipUser(request.sender, blockKey)}
                                            disabled={busy}
                                            className="text-red-300 hover:text-red-200 hover:bg-red-500/10"
                                        >
                                            {relationshipInFlight[blockKey] === "block" ? "Blocking..." : "Block"}
                                        </Button>
                                    </div>
                                </div>
                            );
                        })}

                        {outgoingRequests.map((request) => {
                            const withdrawKey = `outgoing:${request.id}:withdraw`;
                            const blockKey = `sent-request:${request.id}:block`;
                            const isWithdrawing = relationshipInFlight[withdrawKey] === "withdraw";
                            const isBlocking = relationshipInFlight[blockKey] === "block";
                            return (
                                <div
                                    key={request.id}
                                    className="flex flex-col gap-3 border-b border-slate-800/80 py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between"
                                >
                                    <div className="flex items-center gap-3 min-w-0">
                                        <Avatar className="h-10 w-10 border border-slate-700 bg-slate-900">
                                            <AvatarFallback className="bg-slate-900 text-[11px] font-semibold text-slate-300">
                                                {request.receiver.initial}
                                            </AvatarFallback>
                                        </Avatar>
                                        <div className="min-w-0">
                                            <p className="text-sm font-semibold text-white truncate">{request.receiver.username}</p>
                                            <p className="text-xs text-slate-400 truncate">{request.receiver.email}</p>
                                        </div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => void handleWithdrawFriendRequest(request)}
                                            disabled={isWithdrawing || isBlocking}
                                            className="text-amber-300 hover:text-amber-200 hover:bg-amber-500/10"
                                        >
                                            {isWithdrawing ? "Withdrawing..." : "Withdraw"}
                                        </Button>
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => void handleBlockRelationshipUser(request.receiver, blockKey)}
                                            disabled={isWithdrawing || isBlocking}
                                            className="text-red-300 hover:text-red-200 hover:bg-red-500/10"
                                        >
                                            {isBlocking ? "Blocking..." : "Block"}
                                        </Button>
                                    </div>
                                </div>
                            );
                        })}

                        {relationshipFriends.map((friend) => {
                            const removeKey = `friend:${friend.id}:remove`;
                            const blockKey = `friend:${friend.id}:block`;
                            const isRemoving = relationshipInFlight[removeKey] === "remove";
                            const isBlocking = relationshipInFlight[blockKey] === "block";

                            return (
                                <div
                                    key={friend.id}
                                    className="flex flex-col gap-3 border-b border-slate-800/80 py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between"
                                >
                                    <div className="flex items-center gap-3 min-w-0">
                                        <Avatar className="relative h-10 w-10 border border-slate-700 bg-slate-900 overflow-visible">
                                            <AvatarFallback className="bg-slate-900 text-[11px] font-semibold text-slate-300">
                                                {friend.username?.slice(0, 2).toUpperCase() || "??"}
                                            </AvatarFallback>
                                            <span
                                                className="absolute -right-1 -top-1 flex h-5 min-w-[34px] items-center justify-center rounded-full border border-orange-300/50 px-1.5 text-[9px] font-semibold leading-none tabular-nums text-white"
                                                style={{
                                                    background: "linear-gradient(90deg, rgb(234,88,12) 0%, rgb(251,146,60) 100%)",
                                                    boxShadow: "0 0 8px 1px rgba(251,146,60,0.5)",
                                                    textShadow: "0 0 4px rgba(0,0,0,0.45)",
                                                }}
                                                aria-label={`${friend.username ?? "Friend"} RP score ${friend.rp_score ?? 400}`}
                                            >
                                                {friend.rp_score ?? 400}
                                            </span>
                                        </Avatar>
                                        <div className="min-w-0">
                                            <p className="text-sm font-semibold text-white truncate">{friend.username}</p>
                                            <p className="text-xs text-slate-400 truncate">{friend.email}</p>
                                        </div>
                                    </div>
                                    {friend.id === AI_PROFILE_ID ? (
                                        <span className="text-xs text-slate-500">Managed in AI Features</span>
                                    ) : (
                                        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="sm"
                                                onClick={() => void handleRemoveFriend(friend)}
                                                disabled={isRemoving || isBlocking}
                                                className="text-amber-300 hover:text-amber-200 hover:bg-amber-500/10"
                                            >
                                                {isRemoving ? "Removing..." : "Remove"}
                                            </Button>
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="sm"
                                                onClick={() => void handleBlockRelationshipUser(friend, blockKey)}
                                                disabled={isRemoving || isBlocking}
                                                className="text-red-300 hover:text-red-200 hover:bg-red-500/10"
                                            >
                                                {isBlocking ? "Blocking..." : "Block"}
                                            </Button>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}

            </section>

            {(blockedUsersLoading || blockedUsers.length > 0) && (
                <section className={SETTINGS_SECTION_CLASS}>
                    <SettingsSectionHeading icon={Ban}>Blocked users</SettingsSectionHeading>
                    {blockedUsersLoading ? (
                        <div className="h-10 animate-pulse rounded-xl bg-slate-900/70" />
                    ) : (
                        <div>
                            {blockedUsers.map((blockedUser) => (
                                <div
                                    key={blockedUser.id}
                                    className="flex flex-col gap-3 border-b border-slate-800/80 py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between"
                                >
                                    <div className="min-w-0">
                                        <p className="truncate text-sm font-semibold text-white">{blockedUser.username}</p>
                                        <p className="truncate text-xs text-slate-400">{blockedUser.email}</p>
                                    </div>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => void handleUnblockUser(blockedUser.id, blockedUser.username)}
                                        disabled={unblockingUserId === blockedUser.id}
                                        className="text-cyan-300 hover:bg-cyan-500/10 hover:text-cyan-200"
                                    >
                                        {unblockingUserId === blockedUser.id ? "Unblocking..." : "Unblock"}
                                    </Button>
                                </div>
                            ))}
                        </div>
                    )}
                </section>
            )}

            <section id="defaults" className={`${SETTINGS_SECTION_CLASS} scroll-mt-24`}>
                <SettingsSectionHeading icon={SlidersHorizontal}>Preferences</SettingsSectionHeading>

                <form
                    onSubmit={handleUsernameSubmit}
                    className="py-1"
                >
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
                        <div className="space-y-2">
                            <Label htmlFor="username" className="text-slate-200">
                                Username
                            </Label>
                            <Input
                                id="username"
                                value={username}
                                onChange={(e) => setUsername(e.target.value)}
                                minLength={3}
                                required
                                className="h-11 rounded-xl border-slate-800 bg-slate-950/50 text-white"
                            />
                        </div>
                        <Button
                            type="submit"
                            disabled={isUsernameLoading || username === profile.username}
                            className="h-11 rounded-xl bg-slate-100 px-5 font-semibold text-slate-950 hover:bg-white"
                        >
                            {isUsernameLoading ? "Saving..." : "Save"}
                        </Button>
                    </div>
                    {usernameError && <p className="mt-3 text-sm text-red-400">{usernameError}</p>}
                    {usernameSuccess && <p className="mt-3 text-sm text-green-400">Username updated!</p>}
                </form>

                <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-2">
                        <Label htmlFor="defaultPomoDurationMinutes" className="text-slate-200">
                            Pomodoro duration
                        </Label>
                        <Input
                            id="defaultPomoDurationMinutes"
                            type="number"
                            min="1"
                            max={String(MAX_POMO_DURATION_MINUTES)}
                            step="1"
                            value={defaultPomoDurationMinutes}
                            onChange={(e) => setDefaultPomoDurationMinutes(e.target.value)}
                            className="h-11 rounded-xl border-slate-800 bg-slate-950/50 text-white"
                        />
                    </div>

                    <div className="space-y-2">
                        <Label htmlFor="defaultTaskDeadlineTime" className="text-slate-200">
                            Task deadline
                        </Label>
                        <Input
                            id="defaultTaskDeadlineTime"
                            type="time"
                            value={defaultTaskDeadlineTime}
                            onChange={(e) => setDefaultTaskDeadlineTime(e.target.value)}
                            className="h-11 rounded-xl border-slate-800 bg-slate-950/50 text-white"
                        />
                    </div>

                    <div className="space-y-2">
                        <Label htmlFor="defaultFailureCost" className="text-slate-200">
                            Failure cost ({currencySymbol})
                        </Label>
                        <Input
                            id="defaultFailureCost"
                            type="number"
                            min={failureCostBounds.minMajor}
                            max={failureCostBounds.maxMajor}
                            step={failureCostBounds.step}
                            value={defaultFailureCostEuros}
                            onChange={(e) => setDefaultFailureCostEuros(e.target.value)}
                            className="h-11 rounded-xl border-slate-800 bg-slate-950/50 text-white"
                        />
                    </div>

                    <div className="space-y-2">
                        <Label htmlFor="defaultEventDurationMinutes" className="text-slate-200">
                            Event duration
                        </Label>
                        <Input
                            id="defaultEventDurationMinutes"
                            type="number"
                            min="1"
                            max="720"
                            step="1"
                            value={defaultEventDurationMinutes}
                            onChange={(e) => setDefaultEventDurationMinutes(e.target.value)}
                            className="h-11 rounded-xl border-slate-800 bg-slate-950/50 text-white"
                        />
                    </div>

                    <div className="space-y-2">
                        <Label htmlFor="defaultVoucherId" className="text-slate-200">
                            Voucher
                        </Label>
                        <Select
                            value={effectiveDefaultVoucherId}
                            onValueChange={setDefaultVoucherId}
                        >
                            <SelectTrigger
                                id="defaultVoucherId"
                                className="h-11 w-full rounded-xl border-slate-800 bg-slate-950/50 text-white"
                            >
                                <SelectValue placeholder="Select default voucher" />
                            </SelectTrigger>
                            <SelectContent className="bg-slate-900 border-slate-800 text-white">
                                <SelectItem value={profile.id}>Self</SelectItem>
                                {friends.map((friend) => (
                                    <SelectItem key={friend.id} value={friend.id}>
                                        {friend.username} ({friend.email})
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>

                    <div className="space-y-2">
                        <Label htmlFor="currency" className="text-slate-200">
                            Currency
                        </Label>
                        <Select value={currency} onValueChange={handleCurrencyChange}>
                            <SelectTrigger
                                id="currency"
                                className="h-11 w-full rounded-xl border-slate-800 bg-slate-950/50 text-white"
                            >
                                <SelectValue placeholder="Select currency" />
                            </SelectTrigger>
                            <SelectContent className="bg-slate-900 border-slate-800 text-white">
                                {SUPPORTED_CURRENCIES.map((currencyCode) => (
                                    <SelectItem key={currencyCode} value={currencyCode}>
                                        {currencyCode}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>

                    <div className="space-y-2">
                        <Label htmlFor="timezone" className="text-slate-200">
                            Timezone
                        </Label>
                        <Select value={timeZone} onValueChange={handleTimeZoneChange}>
                            <SelectTrigger
                                id="timezone"
                                className="h-11 w-full rounded-xl border-slate-800 bg-slate-950/50 text-white"
                            >
                                <SelectValue placeholder="Select timezone" />
                            </SelectTrigger>
                            <SelectContent className="bg-slate-900 border-slate-800 text-white max-h-80">
                                {timeZoneOptions.map((zone) => (
                                    <SelectItem key={zone} value={zone}>
                                        {formatTimeZoneLabel(zone)}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                </div>

                <div aria-live="polite" className="min-h-5">
                    {isDefaultsLoading ? <p className="text-sm leading-5 text-slate-300">Saving...</p> : null}
                </div>

                <div className="divide-y divide-slate-800">
                    <div className="py-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="deadlineOneHourWarningEnabled" className="text-slate-200">
                                    Deadline warning (1 hour before deadline)
                                </Label>
                            </div>
                            <GlassToggle
                                id="deadlineOneHourWarningEnabled"
                                checked={deadlineOneHourWarningEnabled}
                                onChange={setDeadlineOneHourWarningEnabled}
                            />
                        </div>
                    </div>

                    <div className="py-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="deadlineFinalWarningEnabled" className="flex items-center gap-2 cursor-pointer font-medium text-slate-200">
                                    Final deadline warning (10 minutes before deadline)
                                </Label>
                            </div>
                            <GlassToggle
                                id="deadlineFinalWarningEnabled"
                                checked={deadlineFinalWarningEnabled}
                                onChange={setDeadlineFinalWarningEnabled}
                            />
                        </div>
                    </div>

                    <div className="py-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="deadlineDueWarningEnabled" className="flex items-center gap-2 cursor-pointer font-medium text-slate-200">
                                    Final call at deadline
                                </Label>
                            </div>
                            <GlassToggle
                                id="deadlineDueWarningEnabled"
                                checked={deadlineDueWarningEnabled}
                                onChange={setDeadlineDueWarningEnabled}
                            />
                        </div>
                    </div>

                    <div className="py-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="defaultRequiresProofForAllTasks" className="text-slate-200">
                                    Require proof for all new tasks
                                </Label>
                            </div>
                            <GlassToggle
                                id="defaultRequiresProofForAllTasks"
                                checked={defaultRequiresProofForAllTasks}
                                onChange={setDefaultRequiresProofForAllTasks}
                            />
                        </div>
                    </div>

                    <div className="py-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="autoSubmitAfterProofUpload" className="text-slate-200">
                                    Auto-submit after proof upload
                                </Label>
                            </div>
                            <GlassToggle
                                id="autoSubmitAfterProofUpload"
                                checked={autoSubmitAfterProofUpload}
                                onChange={setAutoSubmitAfterProofUpload}
                            />
                        </div>
                    </div>

                    <div className="py-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="voucherCanViewActiveTasksEnabled" className="text-slate-200">
                                    Allow vouchers to view my active tasks
                                </Label>
                            </div>
                            <GlassToggle
                                id="voucherCanViewActiveTasksEnabled"
                                checked={voucherCanViewActiveTasksEnabled}
                                onChange={setVoucherCanViewActiveTasksEnabled}
                            />
                        </div>
                    </div>

                    <div className="py-4 space-y-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="showFutureTasks" className="text-slate-200">
                                    Show future tasks
                                </Label>
                            </div>
                            <GlassToggle
                                id="showFutureTasks"
                                checked={showFutureTasks}
                                onChange={setShowFutureTasks}
                            />
                        </div>
                        {showFutureTasks && (
                            <div className="ml-4 space-y-4 border-l border-slate-800 pl-4">
                                <div className="flex items-center gap-4">
                                    <div className="flex-1 min-w-0 space-y-1">
                                        <Label htmlFor="futureTasksMuted" className="text-slate-300">
                                            Show future tasks with 0.50 opacity
                                        </Label>
                                    </div>
                                    <GlassToggle
                                        id="futureTasksMuted"
                                        checked={!alwaysShowActiveTasks}
                                        onChange={(muted) => setAlwaysShowActiveTasks(!muted)}
                                    />
                                </div>
                                <div className="flex items-center gap-4">
                                    <div className="flex-1 min-w-0 space-y-1">
                                        <Label htmlFor="futureTasksHorizon" className="text-slate-300">
                                            Don&apos;t show future tasks beyond {futureTasksHorizonDays ?? DEFAULT_FUTURE_TASKS_HORIZON_DAYS} days
                                        </Label>
                                    </div>
                                    <GlassToggle
                                        id="futureTasksHorizon"
                                        checked={futureTasksHorizonDays != null}
                                        onChange={(limit) => setFutureTasksHorizonDays(limit ? DEFAULT_FUTURE_TASKS_HORIZON_DAYS : null)}
                                    />
                                </div>
                                {futureTasksHorizonDays != null && (
                                    <div className="flex items-center gap-4">
                                        <Label htmlFor="futureTasksHorizonDays" className="flex-1 text-slate-400">
                                            Number of days
                                        </Label>
                                        <Input
                                            id="futureTasksHorizonDays"
                                            type="number"
                                            inputMode="numeric"
                                            min={MIN_FUTURE_TASKS_HORIZON_DAYS}
                                            max={MAX_FUTURE_TASKS_HORIZON_DAYS}
                                            className="w-24 text-center"
                                            value={futureTasksHorizonDraft ?? String(futureTasksHorizonDays)}
                                            onChange={(event) => setFutureTasksHorizonDraft(event.target.value)}
                                            onBlur={() => {
                                                if (futureTasksHorizonDraft != null) {
                                                    setFutureTasksHorizonDays(clampHorizonDays(Number(futureTasksHorizonDraft || futureTasksHorizonDays)));
                                                    setFutureTasksHorizonDraft(null);
                                                }
                                            }}
                                        />
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    <div className="py-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="showPastTasks" className="text-slate-200">
                                    Show past tasks in tasks page
                                </Label>
                            </div>
                            <GlassToggle
                                id="showPastTasks"
                                checked={showPastTasks}
                                onChange={setShowPastTasks}
                            />
                        </div>
                    </div>

                    <div className="py-4">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="webNotificationsEnabled" className="text-slate-200">
                                    Enable web push notifications
                                </Label>
                                {webNotificationsError && (
                                    <p className="text-xs text-red-400">{webNotificationsError}</p>
                                )}
                                <div className="pt-2 flex items-center gap-3">
                                    <Button
                                        type="button"
                                        onClick={handleSendTestPush}
                                        disabled={
                                            isTestPushLoading ||
                                            isWebNotificationsLoading ||
                                            !webNotificationsEnabled
                                        }
                                        className="h-8 px-3 text-xs bg-slate-800 text-slate-100 hover:bg-slate-700 disabled:opacity-60"
                                    >
                                        {isTestPushLoading ? "Sending..." : "Send test push"}
                                    </Button>
                                    {testPushStatusMessage && (
                                        <p
                                            className={`text-xs ${
                                                testPushStatusKind === "success"
                                                    ? "text-green-400"
                                                    : "text-red-400"
                                            }`}
                                        >
                                            {testPushStatusMessage}
                                        </p>
                                    )}
                                </div>
                            </div>
                            <GlassToggle
                                id="webNotificationsEnabled"
                                checked={webNotificationsEnabled}
                                disabled={
                                    isWebNotificationsLoading ||
                                    (!webNotificationsEnabled && !canEnableWebNotifications)
                                }
                                onChange={handleWebNotificationsToggle}
                            />
                        </div>
                    </div>
                </div>

                <div aria-live="polite" className="min-h-5">
                    {defaultsError ? (
                        <p className="text-sm leading-5 text-red-400">{defaultsError}</p>
                    ) : defaultsSuccess ? (
                        <p className="text-sm leading-5 text-green-400">Preferences updated!</p>
                    ) : null}
                </div>
            </section>

            <section className={SETTINGS_SECTION_CLASS}>
                <SettingsSectionHeading icon={Bot}>AI</SettingsSectionHeading>
                <div className="py-2">
                    <div className="flex items-center gap-4">
                        <div className="flex-1 min-w-0 space-y-1">
                            <Label htmlFor="aiFriendEnabled" className="text-slate-200">
                                Add AI as a friend
                            </Label>
                        </div>
                        <GlassToggle
                            id="aiFriendEnabled"
                            checked={aiFriendEnabled}
                            disabled={isAiFriendLoading}
                            onChange={handleAiFriendToggle}
                        />
                    </div>
                </div>
                {aiFriendError && <p className="text-sm text-red-400">{aiFriendError}</p>}
                {aiFriendSuccess && <p className="text-sm text-green-400">{aiFriendSuccess}</p>}
            </section>

            <section id="integrations" className={`${SETTINGS_SECTION_CLASS} scroll-mt-24`}>
                <SettingsSectionHeading icon={CalendarDays}>Google Calendar</SettingsSectionHeading>

                <div className="space-y-4">
                    <div className="py-2">
                        <div className="flex items-center gap-4">
                            <div className="flex-1 min-w-0 space-y-1">
                                <Label htmlFor="googleConnectedToggle" className="text-slate-200">
                                    Connect Google
                                </Label>
                            </div>
                            <GlassToggle
                                id="googleConnectedToggle"
                                checked={googleConnected}
                                disabled={isGoogleActionLoading}
                                onChange={handleGoogleConnectionToggle}
                            />
                        </div>
                    </div>

                    {googleConnected && (
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                type="button"
                                variant="ghost"
                                onClick={handleGoogleRefreshCalendars}
                                disabled={isGoogleActionLoading}
                                className="rounded-xl border border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white"
                            >
                                {isGoogleActionLoading ? "Working..." : "Refresh Calendars"}
                            </Button>
                        </div>
                    )}

                    {(googleAccountEmail || googleSelectedCalendarSummary) && (
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                            {googleAccountEmail && <span className="text-slate-200">{googleAccountEmail}</span>}
                            {googleSelectedCalendarSummary && <span>{googleSelectedCalendarSummary}</span>}
                        </div>
                    )}

                    {googleConnected && (
                        <>
                            <div className="space-y-2">
                                <Label htmlFor="googleCalendarSelect" className="text-slate-200">
                                    Sync Calendar
                                </Label>
                                <Select
                                    value={googleSelectedCalendarId || undefined}
                                    onValueChange={handleGoogleCalendarSelection}
                                >
                                    <SelectTrigger
                                        id="googleCalendarSelect"
                                        className="h-11 w-full rounded-xl border-slate-800 bg-slate-950/50 text-white"
                                    >
                                        <SelectValue
                                            placeholder={
                                                isGoogleCalendarsLoading ? "Loading calendars..." : "Select a Google calendar"
                                            }
                                        />
                                    </SelectTrigger>
                                    <SelectContent className="bg-slate-900 border-slate-800 text-white">
                                        {googleCalendars.map((calendar) => (
                                            <SelectItem key={calendar.id} value={calendar.id}>
                                                {calendar.summary}{calendar.primary ? " (Primary)" : ""}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>

                            <div className="border-t border-slate-800 py-4">
                                <div className="flex items-center gap-4">
                                    <div className="flex-1 min-w-0 space-y-1">
                                        <Label htmlFor="googleSyncAppToGoogleEnabled" className="text-slate-200">
                                            Sync Vouch -&gt; Google Calendar
                                        </Label>
                                    </div>
                                    <GlassToggle
                                        id="googleSyncAppToGoogleEnabled"
                                        checked={googleSyncAppToGoogleEnabled}
                                        disabled={!googleSelectedCalendarId || isGoogleActionLoading}
                                        onChange={handleGoogleAppToGoogleToggle}
                                    />
                                </div>
                            </div>

                        </>
                    )}

                    {googleLastError && (
                        <p className="text-sm text-red-400">
                            {googleLastError}
                        </p>
                    )}
                    {googleActionSuccess && (
                        <p className="text-sm text-green-400">
                            {googleActionSuccess}
                        </p>
                    )}
                </div>
            </section>

            <ApiKeySection initialSummary={apiKeySummary} />

            <section className={SETTINGS_SECTION_CLASS}>
                <SettingsSectionHeading icon={HeartHandshake}>Charity</SettingsSectionHeading>
                <div className="py-2">
                    <div className="flex items-center gap-4">
                        <div className="flex-1 min-w-0 space-y-1">
                            <Label htmlFor="charityEnabled" className="text-slate-200">
                                Enable charity mode
                            </Label>
                        </div>
                        <GlassToggle
                            id="charityEnabled"
                            checked={charityEnabled}
                            onChange={handleCharityToggle}
                        />
                    </div>
                </div>
                {charityEnabled ? (
                    <div className="space-y-2">
                        <Label htmlFor="selectedCharityId" className="text-slate-200">
                            Charity
                        </Label>
                        <Select
                            value={selectedCharityId || undefined}
                            onValueChange={handleCharitySelect}
                        >
                            <SelectTrigger
                                id="selectedCharityId"
                                className="h-11 w-full rounded-xl border-slate-800 bg-slate-950/50 text-white"
                            >
                                <SelectValue placeholder="Select one charity" />
                            </SelectTrigger>
                            <SelectContent className="bg-slate-900 border-slate-800 text-white">
                                {charities.map((charity) => (
                                    <SelectItem key={charity.id} value={charity.id} disabled={!charity.is_active}>
                                        {charity.name}{charity.is_active ? "" : " (Unavailable)"}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                ) : null}
            </section>

            <section
                id="account"
                className="scroll-mt-24 space-y-5 border-b border-red-500/20 pb-8"
            >
                <SettingsSectionHeading icon={ShieldAlert} tone="danger">Data &amp; account</SettingsSectionHeading>

                <div className="flex flex-col gap-3 border-b border-slate-800 py-4 sm:flex-row sm:items-center sm:justify-between">
                    <span className="font-medium text-slate-200">Export data</span>
                    <Button
                        type="button"
                        onClick={handleExportData}
                        disabled={isExporting}
                        className="rounded-xl bg-sky-700 font-semibold text-white hover:bg-sky-600"
                    >
                        {isExporting ? "Exporting..." : "Export JSON"}
                    </Button>
                </div>
                {exportError && <p className="text-sm text-red-400">{exportError}</p>}

                <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
                    <span className="font-medium text-red-200">Delete account</span>
                    <Button
                        type="button"
                        variant="destructive"
                        onClick={handleDeleteAccount}
                        disabled={isDeletingAccount || deleteAccountSuccess || isCheckingVoucherConflicts}
                        className="rounded-xl bg-red-700 text-white hover:bg-red-600"
                    >
                        {deleteAccountSuccess
                            ? "Account Deleted"
                            : isDeletingAccount
                                ? "Deleting Account..."
                                : isCheckingVoucherConflicts
                                    ? "Checking..."
                                    : "Delete Account"}
                    </Button>
                </div>
                {deleteAccountError && <p className="text-sm text-red-300">{deleteAccountError}</p>}
                {deleteAccountSuccess && (
                    <p className="text-sm text-green-300">Account successfully deleted. Redirecting...</p>
                )}
            </section>

            <section>
                <Link
                    href="/privacy-policy"
                    className="flex items-center justify-between gap-4 py-4 text-slate-200 transition-colors hover:text-white"
                >
                    <span className="font-medium">Privacy Policy</span>
                    <span aria-hidden="true" className="text-slate-500">
                        &rarr;
                    </span>
                </Link>
            </section>

            <DeleteAccountModal
                open={showDeleteModal}
                voucherConflicts={voucherConflicts}
                isDeletingAccount={isDeletingAccount}
                onCancel={() => setShowDeleteModal(false)}
                onConfirm={handleDeleteAccountConfirm}
            />

        </div>
    );
}
