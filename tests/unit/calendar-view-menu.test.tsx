import test from "node:test";
import assert from "node:assert/strict";
import React, { useState } from "react";
import { JSDOM } from "jsdom";
import type { CalendarView, CalendarDisplayOptions } from "../../src/lib/calendar/views";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, DocumentFragment: dom.window.DocumentFragment, MutationObserver: dom.window.MutationObserver, CustomEvent: dom.window.CustomEvent, getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(Date.now()), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
let CalendarViewMenu: typeof import("../../src/components/calendar/CalendarViewMenu").CalendarViewMenu;
let testing: typeof import("@testing-library/react");
test.before(async () => { testing = await import("@testing-library/react"); ({ CalendarViewMenu } = await import("../../src/components/calendar/CalendarViewMenu")); });
test.afterEach(() => testing.cleanup());

test("view menu switches layouts and keeps only the weekends display option", async () => {
    const { render, fireEvent } = testing;
    function Harness() {
        const [view, setView] = useState<CalendarView>("week");
        const [options, setOptions] = useState<CalendarDisplayOptions>({ weekends: true });
        return <CalendarViewMenu view={view} options={options} onViewChange={setView} onOptionsChange={setOptions} onOpenChange={() => {}} />;
    }
    const ui = render(<Harness />);
    fireEvent.keyDown(ui.getByRole("button", { name: "Calendar view: Week" }), { key: "ArrowDown" });
    const month = await ui.findByRole("menuitemradio", { name: /Month/ });
    assert.equal(ui.getAllByRole("menuitemradio").length, 6);
    assert.equal(ui.queryByText("Show declined events"), null);
    assert.equal(ui.queryByText("Show completed events"), null);
    fireEvent.click(month);
    const trigger = await ui.findByRole("button", { name: "Calendar view: Month" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const weekends = await ui.findByRole("menuitemcheckbox", { name: "Show weekends" });
    assert.equal(weekends.getAttribute("aria-checked"), "true");
    fireEvent.click(weekends);
    assert.equal((await ui.findByRole("menuitemcheckbox", { name: "Show weekends" })).getAttribute("aria-checked"), "false");
});

test("month and year views show real events and drill into the selected day", async () => {
    const { CalendarOverview } = await import("../../src/components/calendar/CalendarOverview");
    const { buildWeekModel } = await import("../../src/components/calendar/model");
    const { render, fireEvent } = testing;
    const start = new Date(2026, 11, 1, 9);
    const end = new Date(2026, 11, 1, 9, 1);
    const anchor = new Date(2026, 11, 1);
    const first = new Date(2026, 0, 1);
    const last = new Date(2027, 0, 1);
    const model = buildWeekModel({ tasks: [{ id: "read", title: "Read", status: "ACTIVE", deadline: new Date(2026, 11, 1, 23, 59).toISOString(), event_start_at: start.toISOString(), event_end_at: end.toISOString(), is_strict: false, start_at: null, google_sync_for_task: false, google_event_start_at: null, postponed_at: null, recurrence_rule_id: null, daily_rule_timezone: null }], pickerTasks: [], blocks: [],  showPastTasks: true }, first, anchor, last);
    const opened: string[] = [];
    const dates: Array<[number, string]> = [];
    const base = { anchor, rangeStart: first, rangeEnd: last, now: anchor, weekends: true, model, onOpenDate: (date: Date, view: CalendarView) => dates.push([date.getDate(), view]), onEventClick: (id: string) => opened.push(id) };
    const ui = render(<CalendarOverview {...base} view="month" />);
    fireEvent.click(ui.getByTitle("09:00 Read"));
    assert.deepEqual(opened, ["event:read"]);
    fireEvent.click(ui.getByRole("button", { name: "Open 1 December 2026" }));
    assert.deepEqual(dates.at(-1), [1, "day"]);
    ui.rerender(<CalendarOverview {...base} view="year" />);
    fireEvent.click(ui.getByRole("button", { name: "Tuesday 1 December 2026, 1 event" }));
    assert.deepEqual(dates.at(-1), [1, "day"]);
    fireEvent.click(ui.getByRole("button", { name: /^December$/ }));
    assert.deepEqual(dates.at(-1), [1, "month"]);
    ui.rerender(<CalendarOverview {...base} view="schedule" />);
    assert.ok(ui.getByText("Read"));
    assert.ok(ui.getByText("09:00 – 09:01"));
});
