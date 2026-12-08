import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { BlockTaskPicker } from "../../src/components/calendar/BlockTaskPicker";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true });
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(Date.now()), 0) as unknown as number;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
// React's legacy input-event fallback in this test environment.
Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
let testing: typeof import("@testing-library/react");
test.before(async () => { testing = await import("@testing-library/react"); });
test.afterEach(() => testing.cleanup());
const endMs = new Date(2030, 0, 2, 12).getTime();
const base = { anchor: new dom.window.DOMRect(10, 100, 100, 60), startMs: endMs - 3600000, endMs, items: [], onPick() {}, onClose() {} };

test("picker offers creation with no existing tasks and schedules with the chosen deadline", async () => {
    const { render, fireEvent, waitFor } = testing;
    const calls: unknown[][] = [];
    const ui = render(<BlockTaskPicker {...base} onCreate={async (...args) => { calls.push(args); return {}; }} />);
    const name = ui.getByLabelText("Event title") as HTMLInputElement;
    // Set the native value so React receives a real input event.
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(name, "Read a chapter");
    fireEvent.input(name);
    fireEvent.submit(name.closest("form")!);
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0][0], "Read a chapter");
    assert.ok(Date.parse(calls[0][1] as string) >= endMs);
});

test("scheduling retry reuses the saved task rather than creating a duplicate", async () => {
    const { render, fireEvent, waitFor } = testing;
    const calls: unknown[][] = [];
    const ui = render(<BlockTaskPicker {...base} onCreate={async (...args) => {
        calls.push(args);
        return { taskId: "saved-task", error: "Task saved, scheduling failed" };
    }} />);
    const name = ui.getByLabelText("Event title") as HTMLInputElement;
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(name, "Read");
    fireEvent.input(name);
    fireEvent.submit(name.closest("form")!);
    await ui.findByRole("alert");
    fireEvent.submit(name.closest("form")!);
    await waitFor(() => assert.equal(calls.length, 2));
    assert.equal(calls[1][2], "saved-task");
});

test("existing task search is secondary and opens on demand", () => {
    const { render, fireEvent } = testing;
    const ui = render(<BlockTaskPicker {...base} onCreate={async () => ({})} />);
    assert.ok(ui.getByLabelText("Event title"));
    assert.equal(ui.queryByLabelText("Search existing events"), null);
    fireEvent.click(ui.getByRole("button", { name: "Attach an existing event instead" }));
    assert.ok(ui.getByLabelText("Search existing events"));
    fireEvent.click(ui.getByRole("button", { name: "Attach an existing event instead" }));
    assert.equal(ui.queryByLabelText("Search existing events"), null);
});

test("saves added subtasks and the edited time range", async () => {
    const { render, fireEvent, waitFor } = testing;
    const calls: unknown[][] = [];
    const previews: number[][] = [];
    const ui = render(<BlockTaskPicker {...base} onRangeChange={(...range) => previews.push(range)} onCreate={async (...args) => { calls.push(args); return {}; }} />);
    fireEvent.change(ui.getByLabelText("Event title"), { target: { value: "Study" } });
    fireEvent.click(ui.getByRole("button", { name: "Add subtask" }));
    fireEvent.change(ui.getByLabelText("Subtask 1"), { target: { value: "Read chapter" } });
    fireEvent.keyDown(ui.getByLabelText("Subtask 1"), { key: "Enter" });
    fireEvent.change(ui.getByLabelText("Subtask 2"), { target: { value: "Take notes" } });
    fireEvent.change(ui.getByLabelText("Start time"), { target: { value: "09:15" } });
    fireEvent.change(ui.getByLabelText("End time"), { target: { value: "10:45" } });
    assert.ok(ui.getByText("90 min"));
    fireEvent.submit(ui.getByLabelText("Event title").closest("form")!);
    await waitFor(() => assert.equal(calls.length, 1));
    const draft = calls[0][3] as { subtasks: string[]; startMs: number; endMs: number };
    assert.deepEqual(draft.subtasks, ["Read chapter", "Take notes"]);
    assert.equal(new Date(draft.startMs).getHours(), 9);
    assert.equal(new Date(draft.endMs).getMinutes(), 45);
    assert.deepEqual(previews.at(-1), [draft.startMs, draft.endMs]);
});

test("rejects reversed time ranges and lets users remove subtask rows", async () => {
    const { render, fireEvent } = testing;
    let calls = 0;
    const ui = render(<BlockTaskPicker {...base} onCreate={async () => { calls++; return {}; }} />);
    fireEvent.change(ui.getByLabelText("Event title"), { target: { value: "Study" } });
    fireEvent.click(ui.getByRole("button", { name: "Add subtask" }));
    fireEvent.click(ui.getByRole("button", { name: "Remove subtask 1" }));
    assert.equal(ui.queryByLabelText("Subtask 1"), null);
    fireEvent.change(ui.getByLabelText("End time"), { target: { value: "10:00" } });
    fireEvent.submit(ui.getByLabelText("Event title").closest("form")!);
    assert.match((await ui.findByRole("alert")).textContent!, /End time must be after/);
    assert.equal(calls, 0);
});

test("composer sends weekly days and an occurrence-count ending with the event", async () => {
    const { render, fireEvent, waitFor } = testing;
    const calls: unknown[][] = [];
    const ui = render(<BlockTaskPicker {...base} onCreate={async (...args) => { calls.push(args); return {}; }} />);
    fireEvent.change(ui.getByLabelText("Event title"), { target: { value: "Weekly planning" } });
    fireEvent.change(ui.getByLabelText("Repeat"), { target: { value: "WEEKLY" } });
    fireEvent.click(ui.getByLabelText("Repeat on Monday"));
    fireEvent.change(ui.getByLabelText("Repeat interval"), { target: { value: "2" } });
    fireEvent.change(ui.getByLabelText("Repetition ends"), { target: { value: "count" } });
    fireEvent.change(ui.getByLabelText("Number of occurrences"), { target: { value: "8" } });
    fireEvent.submit(ui.getByLabelText("Event title").closest("form")!);
    await waitFor(() => assert.equal(calls.length, 1));
    const { recurrence } = calls[0][3] as { recurrence: { frequency: string; interval: number; count: number; timezone: string; days_of_week: number[] } };
    assert.equal(recurrence.frequency, "WEEKLY");
    assert.equal(recurrence.interval, 2);
    assert.equal(recurrence.count, 8);
    assert.ok(recurrence.timezone);
    assert.ok(recurrence.days_of_week.includes(1));
});
