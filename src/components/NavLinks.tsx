'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { CalendarDays, Users, ListTodo, Wallet, X } from "lucide-react";

import styles from "./NavLinks.module.css";

import { haptics } from "@/lib/haptics";
import { createClient } from "@/lib/supabase/client";
import {
    getFriendsVouchRequestsSeenStorageKey,
    getSettingsFriendRequestsSeenStorageKey,
} from "@/lib/settings-badge";

interface NavLinksProps {
    userId?: string;
    username?: string;
    avatarUrl?: string | null;
}

interface NetworkInformationLike {
    saveData?: boolean;
    effectiveType?: string;
}

type IdleWindow = Window & {
    requestIdleCallback?: (callback: IdleRequestCallback, options?: IdleRequestOptions) => number;
    cancelIdleCallback?: (id: number) => void;
};

export function NavLinks({ userId, username = "User", avatarUrl = null }: NavLinksProps) {
    const [expanded, setExpanded] = useState(false);
    const navigationRef = useRef<HTMLElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const cancelClose = useCallback(() => {
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    }, []);
    const closeNavigation = useCallback(() => {
        cancelClose();
        setExpanded(false);
    }, [cancelClose]);

    useEffect(() => {
        if (!expanded) return;
        const onOutside = (event: PointerEvent) => {
            if (!navigationRef.current?.contains(event.target as Node)) closeNavigation();
        };
        const onEscape = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            closeNavigation();
            triggerRef.current?.focus();
        };
        document.addEventListener("pointerdown", onOutside);
        document.addEventListener("keydown", onEscape);
        return () => {
            document.removeEventListener("pointerdown", onOutside);
            document.removeEventListener("keydown", onEscape);
        };
    }, [expanded, closeNavigation]);
    useEffect(() => () => cancelClose(), [cancelClose]);

    const pathname = usePathname();
    const router = useRouter();
    const prefetchedHrefsRef = useRef<Set<string>>(new Set());
    const supabaseRef = useRef(createClient());
    const [settingsBadgeSeenAt, setSettingsBadgeSeenAt] = useState<string | null>(null);
    const [settingsBadgeCount, setSettingsBadgeCount] = useState(0);
    const [settingsBadgeReady, setSettingsBadgeReady] = useState(false);
    const [friendsBadgeSeenAt, setFriendsBadgeSeenAt] = useState<string | null>(null);
    const [friendsBadgeCount, setFriendsBadgeCount] = useState(0);
    const [friendsBadgeReady, setFriendsBadgeReady] = useState(false);

    const markSettingsBadgeSeen = useCallback(
        (visitedAt: string = new Date().toISOString()) => {
            if (!userId) return;
            setSettingsBadgeSeenAt(visitedAt);
            setSettingsBadgeCount(0);
            window.localStorage.setItem(
                getSettingsFriendRequestsSeenStorageKey(userId),
                visitedAt
            );
        },
        [userId]
    );

    const markFriendsBadgeSeen = useCallback(
        (visitedAt: string = new Date().toISOString()) => {
            if (!userId) return;
            setFriendsBadgeSeenAt(visitedAt);
            setFriendsBadgeCount(0);
            window.localStorage.setItem(
                getFriendsVouchRequestsSeenStorageKey(userId),
                visitedAt
            );
        },
        [userId]
    );

    useEffect(() => {
        if (!userId) {
            setSettingsBadgeSeenAt(null);
            setSettingsBadgeCount(0);
            setSettingsBadgeReady(true);
            setFriendsBadgeSeenAt(null);
            setFriendsBadgeCount(0);
            setFriendsBadgeReady(true);
            return;
        }

        setSettingsBadgeReady(false);
        const storedSeenAt = window.localStorage.getItem(
            getSettingsFriendRequestsSeenStorageKey(userId)
        );
        setSettingsBadgeSeenAt(storedSeenAt);
        setSettingsBadgeReady(true);

        setFriendsBadgeReady(false);
        const storedFriendsSeenAt = window.localStorage.getItem(
            getFriendsVouchRequestsSeenStorageKey(userId)
        );
        setFriendsBadgeSeenAt(storedFriendsSeenAt);
        setFriendsBadgeReady(true);
    }, [userId]);

    useEffect(() => {
        if (!userId || !(pathname === "/settings" || pathname.startsWith("/settings/"))) return;
        markSettingsBadgeSeen();
    }, [markSettingsBadgeSeen, pathname, userId]);

    useEffect(() => {
        if (!userId || !(pathname === "/friends" || pathname.startsWith("/friends/"))) return;
        markFriendsBadgeSeen();
    }, [markFriendsBadgeSeen, pathname, userId]);

    useEffect(() => {
        if (!userId || !settingsBadgeReady) return;

        const supabase = supabaseRef.current;
        let isActive = true;

        const refreshSettingsBadgeCount = async () => {
            let query = supabase
                .from("friend_requests")
                .select("id", { count: "exact", head: true })
                .eq("receiver_id", userId)
                .eq("status", "PENDING");

            if (settingsBadgeSeenAt) {
                query = query.gt("created_at", settingsBadgeSeenAt);
            }

            const { count, error } = await query;
            if (!isActive || error) return;
            setSettingsBadgeCount(count ?? 0);
        };

        void refreshSettingsBadgeCount();

        const channel = supabase
            .channel(`settings-friend-request-badge:${userId}`)
            .on(
                "postgres_changes",
                {
                    event: "*",
                    schema: "public",
                    table: "friend_requests",
                    filter: `receiver_id=eq.${userId}`,
                },
                () => {
                    void refreshSettingsBadgeCount();
                }
            )
            .subscribe();

        return () => {
            isActive = false;
            void supabase.removeChannel(channel);
        };
    }, [settingsBadgeReady, settingsBadgeSeenAt, userId]);

    useEffect(() => {
        if (!userId || !friendsBadgeReady) return;

        const supabase = supabaseRef.current;
        let isActive = true;

        const refreshFriendsBadgeCount = async () => {
            let taskQuery = supabase
                .from("tasks")
                .select("id", { count: "exact", head: true })
                .eq("voucher_id", userId)
                .neq("user_id", userId)
                .in("status", ["AWAITING_VOUCHER", "MARKED_COMPLETE"]);

            if (friendsBadgeSeenAt) {
                taskQuery = taskQuery.gt("marked_completed_at", friendsBadgeSeenAt);
            }
            let rectificationQuery = supabase.from("rectification_requests" as any)
                .select("id", { count: "exact", head: true })
                .eq("target_voucher_id", userId)
                .eq("target_type", "ORIGINAL_VOUCHER")
                .eq("state", "PENDING_HUMAN");
            if (friendsBadgeSeenAt) rectificationQuery = rectificationQuery.gt("updated_at", friendsBadgeSeenAt);
            const [taskResult, rectificationResult] = await Promise.all([taskQuery, rectificationQuery]);
            if (!isActive || taskResult.error || rectificationResult.error) return;
            setFriendsBadgeCount((taskResult.count ?? 0) + (rectificationResult.count ?? 0));
        };

        void refreshFriendsBadgeCount();

        const channel = supabase
            .channel(`friends-vouch-request-badge:${userId}`)
            .on(
                "postgres_changes",
                {
                    event: "*",
                    schema: "public",
                    table: "tasks",
                    filter: `voucher_id=eq.${userId}`,
                },
                () => {
                    void refreshFriendsBadgeCount();
                }
            )
            .on(
                "postgres_changes",
                { event: "*", schema: "public", table: "rectification_requests", filter: `target_voucher_id=eq.${userId}` },
                () => { void refreshFriendsBadgeCount(); }
            )
            .subscribe();

        return () => {
            isActive = false;
            void supabase.removeChannel(channel);
        };
    }, [friendsBadgeReady, friendsBadgeSeenAt, userId]);

    const links = useMemo(
        () => [
            { href: "/tasks", label: "Events" },
            { href: "/calendar", label: "Calendar" },
            { href: "/friends", label: "Friends", badge: friendsBadgeCount > 0 ? friendsBadgeCount : undefined },
            { href: "/ledger", label: "Ledger" },
            { href: "/settings", label: "Settings", badge: settingsBadgeCount > 0 ? settingsBadgeCount : undefined },
        ],
        [friendsBadgeCount, settingsBadgeCount]
    );

    const prefetchLink = useCallback(
        (href: string) => {
            if (prefetchedHrefsRef.current.has(href)) return;
            prefetchedHrefsRef.current.add(href);
            void router.prefetch(href);
        },
        [router]
    );

    useEffect(() => {
        const idleWindow = window as IdleWindow;
        const uniqueHrefs = [...new Set(links.map((link) => link.href))];
        const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
        const isConstrainedNetwork =
            Boolean(connection?.saveData) ||
            connection?.effectiveType === "slow-2g" ||
            connection?.effectiveType === "2g";
        const hrefsToWarm = isConstrainedNetwork ? uniqueHrefs.slice(0, 3) : uniqueHrefs;
        let cancelled = false;
        let timeoutId: number | null = null;
        let idleId: number | null = null;

        const warmup = () => {
            hrefsToWarm.forEach((href, index) => {
                window.setTimeout(() => {
                    if (cancelled) return;
                    prefetchLink(href);
                }, index * 120);
            });
        };

        if (idleWindow.requestIdleCallback) {
            idleId = idleWindow.requestIdleCallback(warmup, { timeout: 1200 });
        } else {
            timeoutId = window.setTimeout(warmup, 220);
        }

        return () => {
            cancelled = true;
            if (timeoutId !== null) {
                window.clearTimeout(timeoutId);
            }
            if (idleId !== null && idleWindow.cancelIdleCallback) {
                idleWindow.cancelIdleCallback(idleId);
            }
        };
    }, [links, prefetchLink]);

    return (
        <nav
            ref={navigationRef}
            aria-label="Primary"
            className={styles.island}
            data-expanded={expanded}
            onPointerEnter={(event) => {
                cancelClose();
                if (event.pointerType === "mouse") setExpanded(true);
            }}
            onPointerLeave={() => {
                cancelClose();
                closeTimerRef.current = setTimeout(() => {
                    if (!navigationRef.current?.contains(document.activeElement)) setExpanded(false);
                }, 180);
            }}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) closeNavigation();
            }}
        >
            <div className={styles.surface} aria-hidden="true" />
            <button
                ref={triggerRef}
                type="button"
                className={styles.trigger}
                aria-label={expanded ? "Close navigation" : "Open navigation"}
                aria-expanded={expanded}
                aria-controls="radial-navigation"
                onClick={() => { cancelClose(); setExpanded((value) => !value); }}
                onKeyDown={(event) => {
                    if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setExpanded(true);
                        requestAnimationFrame(() => navigationRef.current?.querySelector<HTMLAnchorElement>("a")?.focus());
                    }
                }}
            >
                {expanded && <X size={18} />}
                {!expanded && (settingsBadgeCount > 0 || friendsBadgeCount > 0) && <span className={styles.notification} />}
            </button>
            <div id="radial-navigation" inert={!expanded} className={styles.destinations}>
                {links.map((link, index) => {
                    const isActive = pathname === link.href || pathname.startsWith(`${link.href}/`);
                    const Icon = link.href === "/tasks" ? ListTodo : link.href === "/calendar" ? CalendarDays : link.href === "/friends" ? Users : Wallet;
                    const stackPositions = [[-32, 0, 0], [-16, 0, 0], [0, 0, 0], [16, 0, 0], [32, 0, 0]];
                    const positions = [[-120, 26], [-85, 100], [0, 130], [85, 100], [120, 26]];
                    return (
                        <Link
                            key={link.href}
                            href={link.href}
                            prefetch
                            className={styles.destination}
                            style={{
                                "--stack-x": `${stackPositions[index][0]}px`,
                                "--stack-y": `${stackPositions[index][1]}px`,
                                "--stack-rotation": `${stackPositions[index][2]}deg`,
                                "--stack-order": links.length - index,
                                "--nav-x": `${positions[index][0]}px`,
                                "--nav-y": `${positions[index][1]}px`,
                                "--nav-delay": `${index * 25}ms`,
                            } as React.CSSProperties}
                            aria-label={link.badge ? `${link.label}, ${link.badge} pending requests` : link.label}
                            aria-current={isActive ? "page" : undefined}
                            onMouseEnter={() => prefetchLink(link.href)}
                            onFocus={() => { cancelClose(); prefetchLink(link.href); }}
                            onTouchStart={() => prefetchLink(link.href)}
                            onClick={() => { haptics.light(); closeNavigation(); }}
                        >
                            <span className={styles.icon}>
                                {link.href === "/settings" ? (
                                    avatarUrl ? <img src={avatarUrl} alt="" className={styles.avatar} /> : <span className={styles.initials}>{username.slice(0, 2).toUpperCase()}</span>
                                ) : <Icon size={20} strokeWidth={1.7} />}
                                {link.badge !== undefined && <span className={styles.badge}>{link.badge > 99 ? "99+" : link.badge}</span>}
                            </span>
                            <span className={styles.label}>{link.label}</span>
                        </Link>
                    );
                })}
            </div>
        </nav>
    );
}
