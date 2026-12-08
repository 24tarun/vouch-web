import type { TaskStatus } from "@/lib/xstate/task-machine";

export type CalendarStatus = TaskStatus;

export const BLOCK_COLORS = [
    { name: "blue", hex: "#2563eb" },
    { name: "red", hex: "#dc2626" },
    { name: "yellow", hex: "#fbbf24" },
    { name: "green", hex: "#34d399" },
    { name: "purple", hex: "#a78bfa" },
    { name: "orange", hex: "#fb923c" },
    { name: "brown", hex: "#b98968" },
    { name: "pink", hex: "#f472b6" },
] as const;

export function blockFillColor(color: string | null): string {
    if (color === "teal") return "#2dd4bf";
    if (color === "slate") return "#94a3b8";
    return BLOCK_COLORS.find((entry) => entry.name === color)?.hex ?? BLOCK_COLORS[0].hex;
}

export function blockHasDarkFill(color: string | null): boolean {
    return color === "blue" || color === "red" || color === null;
}

export function statusDotClass(status: CalendarStatus): string {
    switch (status) {
        case "ACTIVE":
        case "ESCALATED":
            return "bg-blue-400";
        case "POSTPONED":
            return "bg-[#66A3FF]";
        case "MARKED_COMPLETE":
        case "ACCEPTED":
        case "AUTO_ACCEPTED":
        case "AI_ACCEPTED":
            return "bg-emerald-400";
        case "AWAITING_VOUCHER":
        case "AWAITING_AI":
            return "bg-amber-400";
        case "AWAITING_USER":
        case "RECTIFIED":
            return "bg-orange-400";
        case "AWAITING_RECTIFICATION":
            return "bg-violet-400";
        case "SETTLED":
            return "bg-fuchsia-400";
        case "AI_DENIED":
        case "DENIED":
        case "MISSED":
        case "SURRENDERED":
            return "bg-red-500";
        default:
            return "bg-slate-400";
    }
}

export const TODAY_GLOW_STYLE = {
    textShadow: "0 0 10px rgba(147, 197, 253, 0.95), 0 0 22px rgba(59, 130, 246, 0.85)",
} as const;

export function statusFillColor(status: CalendarStatus): string {
    switch (status) {
        case "ACTIVE":
        case "ESCALATED":
            return "#60a5fa";
        case "POSTPONED":
            return "#66A3FF";
        case "MARKED_COMPLETE":
        case "ACCEPTED":
        case "AUTO_ACCEPTED":
        case "AI_ACCEPTED":
            return "#34d399";
        case "AWAITING_VOUCHER":
        case "AWAITING_AI":
            return "#fbbf24";
        case "AWAITING_USER":
        case "RECTIFIED":
            return "#fb923c";
        case "AWAITING_RECTIFICATION":
            return "#a78bfa";
        case "SETTLED":
            return "#e879f9";
        case "AI_DENIED":
        case "DENIED":
        case "MISSED":
        case "SURRENDERED":
            return "#ef4444";
        default:
            return "#94a3b8";
    }
}
