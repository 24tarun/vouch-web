import { useCallback, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { cancelRepetition, overrideTask, ownerTempDeleteTask, setRecurrencePaused, surrenderTask } from "@/actions/tasks";
import { escalateToHumanVoucher } from "@/actions/voucher";
import { createClient as createBrowserSupabaseClient } from "@/lib/supabase/client";
import { runOptimisticMutation } from "@/lib/ui/runOptimisticMutation";
import type { TaskWithRelations } from "@/lib/types";

interface FriendOption {
    id: string;
    username: string | null;
    email: string;
}

interface UseTaskDetailActionsArgs {
    taskState: TaskWithRelations;
    viewerId: string;
    canTempDelete: boolean;
    canSurrender: boolean;
    formattedFailureCost: string;
    hasUsedOverrideThisMonth: boolean;
    isRepetitionStopped: boolean;
    escalationPending: boolean;
    setEscalationPending: Dispatch<SetStateAction<boolean>>;
    setShowEscalationPicker: Dispatch<SetStateAction<boolean>>;
    setFriends: Dispatch<SetStateAction<FriendOption[]>>;
    friendsLoading: boolean;
    setFriendsLoading: Dispatch<SetStateAction<boolean>>;
    setIsRepetitionStopped: Dispatch<SetStateAction<boolean>>;
    setTaskState: Dispatch<SetStateAction<TaskWithRelations>>;
    setActionPending: (action: string, pending: boolean) => void;
    isActionPending: (action: string) => boolean;
    refreshInBackground: () => void;
    pushToTasks: () => void;
}

export function useTaskDetailActions({
    taskState,
    viewerId,
    canTempDelete,
    canSurrender,
    formattedFailureCost,
    hasUsedOverrideThisMonth,
    isRepetitionStopped,
    escalationPending,
    setEscalationPending,
    setShowEscalationPicker,
    setFriends,
    friendsLoading,
    setFriendsLoading,
    setIsRepetitionStopped,
    setTaskState,
    setActionPending,
    isActionPending,
    refreshInBackground,
    pushToTasks,
}: UseTaskDetailActionsArgs) {
    const handleOverride = useCallback(async () => {
        if (isActionPending("override")) return;
        if (hasUsedOverrideThisMonth) {
            toast.error("You have already used your override for this month");
            return;
        }
        if (!confirm("Are you sure? This uses your 1 monthly Override pass and will settle the event without failure cost.")) return;

        setActionPending("override", true);
        const optimisticUpdatedAt = new Date().toISOString();

        await runOptimisticMutation({
            captureSnapshot: () => ({ taskState }),
            applyOptimistic: () => {
                setTaskState((prev) => ({
                    ...prev,
                    status: "SETTLED",
                    updated_at: optimisticUpdatedAt,
                }));
            },
            runMutation: () => overrideTask(taskState.id),
            rollback: (snapshot) => {
                setTaskState(snapshot.taskState);
            },
            onSuccess: () => {
                refreshInBackground();
            },
        });

        setActionPending("override", false);
    }, [hasUsedOverrideThisMonth, isActionPending, refreshInBackground, setActionPending, setTaskState, taskState]);

    const handleCancelRepetition = useCallback(async () => {
        if (isRepetitionStopped || isActionPending("cancelRepetition")) return;
        if (!confirm("Are you sure you want to stop future repetitions? This event will remain, but no more will be created.")) return;

        setActionPending("cancelRepetition", true);

        await runOptimisticMutation({
            captureSnapshot: () => ({ taskState, isRepetitionStopped }),
            applyOptimistic: () => {
                setIsRepetitionStopped(true);
                setTaskState((prev) => ({
                    ...prev,
                    recurrence_rule_id: null,
                    recurrence_rule: null,
                }));
            },
            runMutation: () => cancelRepetition(taskState.id),
            rollback: (snapshot) => {
                setTaskState(snapshot.taskState);
                setIsRepetitionStopped(snapshot.isRepetitionStopped);
            },
            onSuccess: () => {
                refreshInBackground();
            },
        });

        setActionPending("cancelRepetition", false);
    }, [isActionPending, isRepetitionStopped, refreshInBackground, setActionPending, setIsRepetitionStopped, setTaskState, taskState]);

    const handleSetRecurrencePaused = useCallback(async () => {
        if (!taskState.recurrence_rule || isActionPending("setRecurrencePaused")) return;

        const nextPaused = !Boolean(taskState.recurrence_rule.paused_at);
        setActionPending("setRecurrencePaused", true);

        const response = await runOptimisticMutation({
            captureSnapshot: () => ({ taskState }),
            applyOptimistic: () => {
                setTaskState((prev) => ({
                    ...prev,
                    recurrence_rule: prev.recurrence_rule
                        ? {
                            ...prev.recurrence_rule,
                            paused_at: nextPaused ? new Date().toISOString() : null,
                        }
                        : null,
                }));
            },
            runMutation: () => setRecurrencePaused(taskState.id, nextPaused),
            rollback: (snapshot) => {
                setTaskState(snapshot.taskState);
            },
            onSuccess: () => {
                toast.success(nextPaused ? "Repetitions paused" : "Repetitions resumed");
                refreshInBackground();
            },
        });

        setActionPending("setRecurrencePaused", false);
        return response;
    }, [isActionPending, refreshInBackground, setActionPending, setTaskState, taskState]);

    const handleTempDelete = useCallback(async () => {
        if (isActionPending("tempDelete") || !canTempDelete) return;
        setActionPending("tempDelete", true);

        const result = await ownerTempDeleteTask(taskState.id);
        if (result?.error) {
            toast.error(result.error);
            setActionPending("tempDelete", false);
            return;
        }

        refreshInBackground();
        pushToTasks();
        setActionPending("tempDelete", false);
    }, [canTempDelete, isActionPending, pushToTasks, refreshInBackground, setActionPending, taskState.id]);

    const handleSurrender = useCallback(async () => {
        if (isActionPending("surrender") || !canSurrender) return;
        const recurrenceNote = taskState.recurrence_rule_id ? " Future repetitions will continue." : "";
        if (!confirm(
            `Surrender this event? This immediately ends the event and adds ${formattedFailureCost} to your failure ledger.${recurrenceNote}`
        )) return;

        setActionPending("surrender", true);
        const optimisticUpdatedAt = new Date().toISOString();
        const result = await runOptimisticMutation({
            captureSnapshot: () => ({ taskState }),
            applyOptimistic: () => {
                setTaskState((prev) => ({
                    ...prev,
                    status: "SURRENDERED",
                    updated_at: optimisticUpdatedAt,
                }));
            },
            runMutation: () => surrenderTask(taskState.id),
            rollback: (snapshot) => setTaskState(snapshot.taskState),
            onSuccess: refreshInBackground,
        });

        if (!result.ok) refreshInBackground();
        setActionPending("surrender", false);
    }, [
        canSurrender,
        formattedFailureCost,
        isActionPending,
        refreshInBackground,
        setActionPending,
        setTaskState,
        taskState,
    ]);

    const loadFriendsForEscalation = useCallback(async () => {
        if (friendsLoading) return;
        setFriendsLoading(true);
        try {
            const supabase = createBrowserSupabaseClient();
            const { data, error } = await supabase
                .from("friendships")
                .select("friend_id, friend:profiles!friendships_friend_id_fkey(id, username, email)")
                .eq("user_id", viewerId);

            if (!error && data) {
                const friendsList = data
                    .map((f) => f.friend as unknown as FriendOption | null)
                    .filter((f): f is FriendOption => Boolean(f && f.id));
                setFriends(friendsList);
            }
        } catch (error) {
            console.error("Failed to load friends:", error);
        } finally {
            setFriendsLoading(false);
        }
    }, [friendsLoading, setFriends, setFriendsLoading, viewerId]);

    const handleEscalateToFriend = useCallback(async (friendId: string) => {
        if (escalationPending) return;
        setEscalationPending(true);

        const result = await escalateToHumanVoucher(taskState.id, friendId);

        if (result?.error) {
            toast.error(result.error);
        } else if (result?.success) {
            toast.success("Event escalated to friend for review");
            setShowEscalationPicker(false);
            refreshInBackground();
        }

        setEscalationPending(false);
    }, [escalationPending, refreshInBackground, setEscalationPending, setShowEscalationPicker, taskState.id]);

    return {
        handleOverride,
        handleSetRecurrencePaused,
        handleCancelRepetition,
        handleTempDelete,
        handleSurrender,
        loadFriendsForEscalation,
        handleEscalateToFriend,
    };
}
