"use client";

import { ChevronDown } from "lucide-react";
import {
    DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuRadioGroup,
    DropdownMenuRadioItem, DropdownMenuCheckboxItem, DropdownMenuSeparator, DropdownMenuShortcut,
} from "@/components/ui/dropdown-menu";
import { CALENDAR_VIEWS, type CalendarView, type CalendarDisplayOptions } from "@/lib/calendar/views";

interface Props {
    view: CalendarView;
    options: CalendarDisplayOptions;
    onViewChange: (view: CalendarView) => void;
    onOptionsChange: (options: CalendarDisplayOptions) => void;
    onOpenChange: (open: boolean) => void;
}
export function CalendarViewMenu({ view, options, onViewChange, onOptionsChange, onOpenChange }: Props) {
    return (
        <DropdownMenu onOpenChange={onOpenChange}>
            <DropdownMenuTrigger asChild>
                <button type="button" aria-label={`Calendar view: ${CALENDAR_VIEWS.find((entry) => entry.value === view)?.label}`} className="ml-auto flex items-center gap-3 rounded-full border border-slate-700 bg-slate-900/60 px-4 py-2 text-sm font-medium text-slate-200 outline-none transition-colors hover:bg-slate-800 focus-visible:ring-2 focus-visible:ring-blue-400">
                    {CALENDAR_VIEWS.find((entry) => entry.value === view)?.label}<ChevronDown size={14} className="text-slate-400" />
                </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={8} className="z-[80] w-64 rounded-xl border-slate-700 bg-slate-900 p-2 text-slate-200 shadow-xl shadow-black/30">
                <DropdownMenuRadioGroup value={view} onValueChange={(value) => onViewChange(value as CalendarView)}>
                    {CALENDAR_VIEWS.map((entry) => <DropdownMenuRadioItem key={entry.value} value={entry.value} className="min-h-10 rounded-lg pl-8 text-sm focus:bg-slate-800 focus:text-white [&_svg]:text-blue-300">{entry.label}<DropdownMenuShortcut className="text-slate-500 opacity-100">{entry.shortcut}</DropdownMenuShortcut></DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator className="my-2 bg-slate-700/70" />
                {([
                    ["weekends", "Show weekends"],
                ] as const).map(([key, label]) => <DropdownMenuCheckboxItem key={key} checked={options[key]} onCheckedChange={(checked) => onOptionsChange({ ...options, [key]: checked === true })} onSelect={(event) => event.preventDefault()} className="min-h-10 rounded-lg pl-8 text-sm focus:bg-slate-800 focus:text-white [&_svg]:text-blue-300">{label}</DropdownMenuCheckboxItem>)}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
