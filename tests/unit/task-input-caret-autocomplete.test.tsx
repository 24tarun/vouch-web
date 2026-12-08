import test from "node:test";
import assert from "node:assert/strict";
import { TextDecoder, TextEncoder } from "node:util";
import { JSDOM } from "jsdom";
import React from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { TaskDetailStatsStrip } from "../../src/app/(app)/tasks/[id]/task-detail/sections/task-detail-stats-strip";
import { TaskInput } from "../../src/components/TaskInput";
import type { Profile } from "../../src/lib/types";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });

const globalAny = globalThis as typeof globalThis & {
    window: Window & typeof globalThis;
    document: Document;
    navigator: Navigator;
    HTMLElement: typeof HTMLElement;
    Node: typeof Node;
    TextEncoder: typeof TextEncoder;
    TextDecoder: typeof TextDecoder;
    IS_REACT_ACT_ENVIRONMENT: boolean;
    requestAnimationFrame?: (callback: FrameRequestCallback) => number;
    cancelAnimationFrame?: (handle: number) => void;
};

globalAny.window = dom.window as unknown as Window & typeof globalThis;
globalAny.document = dom.window.document;
Object.defineProperty(globalAny, "navigator", {
    value: dom.window.navigator,
    configurable: true,
});
globalAny.HTMLElement = dom.window.HTMLElement;
globalAny.Node = dom.window.Node;
globalAny.TextEncoder = TextEncoder as unknown as typeof globalAny.TextEncoder;
globalAny.TextDecoder = TextDecoder as unknown as typeof globalAny.TextDecoder;
globalAny.IS_REACT_ACT_ENVIRONMENT = true;
globalAny.requestAnimationFrame = (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
};
globalAny.cancelAnimationFrame = () => {};
globalAny.window.requestAnimationFrame = globalAny.requestAnimationFrame;
globalAny.window.cancelAnimationFrame = globalAny.cancelAnimationFrame;

const htmlElementPrototype = globalAny.HTMLElement.prototype as {
    attachEvent?: (...args: unknown[]) => void;
    detachEvent?: (...args: unknown[]) => void;
    scrollIntoView?: (...args: unknown[]) => void;
};
if (!htmlElementPrototype.attachEvent) {
    htmlElementPrototype.attachEvent = () => { };
}
if (!htmlElementPrototype.detachEvent) {
    htmlElementPrototype.detachEvent = () => { };
}
if (!htmlElementPrototype.scrollIntoView) {
    htmlElementPrototype.scrollIntoView = () => { };
}

test.afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
});

function setTitleInputValueAndCaret(input: HTMLInputElement, value: string): void {
    fireEvent.focus(input);
    fireEvent.input(input, { target: { value } });
    input.setSelectionRange(value.length, value.length);
    fireEvent.select(input);
}

function buildProfile(id: string, username: string, email: string): Profile {
    return {
        id,
        username,
        email,
        currency: "EUR",
        default_pomo_duration_minutes: 25,
        default_event_duration_minutes: 60,
        default_task_deadline_time: "23:00",
        default_failure_cost_cents: 100,
        default_voucher_id: null,
        default_requires_proof_for_all_tasks: false,
        auto_submit_after_proof_upload: true,
        strict_pomo_enabled: false,
        deadline_one_hour_warning_enabled: true,
        deadline_final_warning_enabled: true,
        deadline_due_warning_enabled: true,
        voucher_can_view_active_tasks: true,
        always_show_active_tasks: false,
        show_past_tasks: true,
        charity_enabled: false,
        selected_charity_id: null,
        timezone: "UTC",
        timezone_user_set: false,
        hide_tips: false,
        created_at: "2026-01-01T00:00:00.000Z",
    };
}

test("typing partial keyword keeps caret at native input end while ghost suffix appears", async () => {
    const selfId = "self-1";
    const friends = [buildProfile("friend-1", "madhu", "madhu@example.com")];

    const view = render(
        <TaskInput
            friends={friends}
            defaultFailureCostEuros="1.00"
            defaultCurrency="EUR"
            defaultVoucherId={selfId}
            defaultEventDurationMinutes={60}
            defaultTaskDeadlineTime="23:00"
            defaultRequiresProofForAllTasks={false}
            selfUserId={selfId}
        />
    );

    const input = view.getByPlaceholderText("Event title") as HTMLInputElement;
    const typed = "check dustbin emptiness tmr";
    setTitleInputValueAndCaret(input, typed);
    await waitFor(() => {
        assert.equal(view.getByTestId("task-input-completion-suffix").textContent, "w");
    });

    await waitFor(() => {
        assert.equal(input.value, "check dustbin emptiness tmr");
        assert.equal(input.selectionStart, input.value.length);
    });
    assert.equal(view.getByTestId("task-input-completion-suffix").textContent, "w");
});

test("Tab accepts completion atomically and places caret at inserted token end", async () => {
    const selfId = "self-1";
    const friends = [buildProfile("friend-1", "madhu", "madhu@example.com")];

    const view = render(
        <TaskInput
            friends={friends}
            defaultFailureCostEuros="1.00"
            defaultCurrency="EUR"
            defaultVoucherId={selfId}
            defaultEventDurationMinutes={60}
            defaultTaskDeadlineTime="23:00"
            defaultRequiresProofForAllTasks={false}
            selfUserId={selfId}
        />
    );

    const input = view.getByPlaceholderText("Event title") as HTMLInputElement;
    const typed = "check dustbin emptiness tmr";
    setTitleInputValueAndCaret(input, typed);
    await waitFor(() => {
        assert.equal(view.getByTestId("task-input-completion-suffix").textContent, "w");
    });
    fireEvent.keyDown(input, { key: "Tab", code: "Tab" });

    await waitFor(() => {
        assert.equal(input.value, "check dustbin emptiness tmrw");
        assert.equal(input.selectionStart, input.value.length);
    });
    assert.equal(view.queryByTestId("task-input-completion-suffix"), null);
});

test("tapping ghost suffix accepts completion and places caret at inserted token end", async () => {
    const selfId = "self-1";
    const friends = [buildProfile("friend-1", "madhu", "madhu@example.com")];

    const view = render(
        <TaskInput
            friends={friends}
            defaultFailureCostEuros="1.00"
            defaultCurrency="EUR"
            defaultVoucherId={selfId}
            defaultEventDurationMinutes={60}
            defaultTaskDeadlineTime="23:00"
            defaultRequiresProofForAllTasks={false}
            selfUserId={selfId}
        />
    );

    const input = view.getByPlaceholderText("Event title") as HTMLInputElement;
    const typed = "check dustbin emptiness tmr";
    setTitleInputValueAndCaret(input, typed);
    const suffix = await waitFor(() => {
        const node = view.getByTestId("task-input-completion-suffix");
        assert.equal(node.textContent, "w");
        return node;
    });
    fireEvent.click(suffix);

    await waitFor(() => {
        assert.equal(input.value, "check dustbin emptiness tmrw");
        assert.equal(input.selectionStart, input.value.length);
    });
    assert.equal(view.queryByTestId("task-input-completion-suffix"), null);
});

test("tapping completion fragment does not auto-accept completion", async () => {
    const selfId = "self-1";
    const friends = [buildProfile("friend-1", "madhu", "madhu@example.com")];

    const view = render(
        <TaskInput
            friends={friends}
            defaultFailureCostEuros="1.00"
            defaultCurrency="EUR"
            defaultVoucherId={selfId}
            defaultEventDurationMinutes={60}
            defaultTaskDeadlineTime="23:00"
            defaultRequiresProofForAllTasks={false}
            selfUserId={selfId}
        />
    );

    const input = view.getByPlaceholderText("Event title") as HTMLInputElement;
    const typed = "check dustbin emptiness tmr";
    setTitleInputValueAndCaret(input, typed);
    const fragmentNode = await waitFor(() => {
        const candidates = view.getAllByTestId("task-input-completion-fragment");
        const target = candidates.find((node) => node.textContent === "tmr");
        assert.ok(target);
        return target;
    });
    fireEvent.click(fragmentNode);

    await waitFor(() => {
        assert.equal(input.value, "check dustbin emptiness tmr");
        assert.equal(input.selectionStart, input.value.length);
    });
    assert.equal(view.getByTestId("task-input-completion-suffix").textContent, "w");
});

test("weekday completion suffix is contiguous with typed fragment in overlay stream", async () => {
    const selfId = "self-1";
    const friends = [buildProfile("friend-1", "madhu", "madhu@example.com")];

    const view = render(
        <TaskInput
            friends={friends}
            defaultFailureCostEuros="1.00"
            defaultCurrency="EUR"
            defaultVoucherId={selfId}
            defaultEventDurationMinutes={60}
            defaultTaskDeadlineTime="23:00"
            defaultRequiresProofForAllTasks={false}
            selfUserId={selfId}
        />
    );

    const input = view.getByPlaceholderText("Event title") as HTMLInputElement;
    const typed = "groceries mond";
    setTitleInputValueAndCaret(input, typed);

    const suffix = await waitFor(() => {
        const node = view.getByTestId("task-input-completion-suffix");
        assert.equal(node.textContent, "ay");
        return node;
    });

    assert.equal(suffix.parentElement?.textContent, "groceries monday");
});

test("Tab completion is ignored during composition and only applies after composition ends", async () => {
    const selfId = "self-1";
    const friends = [buildProfile("friend-1", "madhu", "madhu@example.com")];

    const view = render(
        <TaskInput
            friends={friends}
            defaultFailureCostEuros="1.00"
            defaultCurrency="EUR"
            defaultVoucherId={selfId}
            defaultEventDurationMinutes={60}
            defaultTaskDeadlineTime="23:00"
            defaultRequiresProofForAllTasks={false}
            selfUserId={selfId}
        />
    );

    const input = view.getByPlaceholderText("Event title") as HTMLInputElement;
    const typed = "check dustbin emptiness tmr";
    setTitleInputValueAndCaret(input, typed);

    await waitFor(() => {
        assert.equal(view.getByTestId("task-input-completion-suffix").textContent, "w");
    });

    fireEvent.keyDown(input, { key: "Tab", code: "Tab", isComposing: true });

    await waitFor(() => {
        assert.equal(input.value, typed);
        assert.equal(view.getByTestId("task-input-completion-suffix").textContent, "w");
    });

    fireEvent.keyDown(input, { key: "Tab", code: "Tab", isComposing: false });

    await waitFor(() => {
        assert.equal(input.value, "check dustbin emptiness tmrw");
        assert.equal(input.selectionStart, input.value.length);
    });
});

test('task details use the compact deadline', () => {
    const view = render(<TaskDetailStatsStrip deadline={new Date(2026, 8, 17, 23, 59)} status="ACTIVE" formattedFailureCost="€1" voucherLabel="madhu" totalPomoSeconds={0} sessionCount={0} proofRequired />);
    assert.ok(view.getByText('Thu 17/09 23:59'));
});
