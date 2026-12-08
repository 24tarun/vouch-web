import assert from "node:assert/strict";
import test from "node:test";
import { calendarEventRange } from "../../src/lib/calendar/event-range";

test("deadline-only records occupy one minute beginning at their deadline", () => {
    const deadline = new Date(2026, 11, 1, 23, 59, 0).toISOString();
    const range = calendarEventRange({ deadline });
    assert.ok(range);
    assert.equal(range.startMs, Date.parse(deadline));
    assert.equal(range.endMs - range.startMs, 60_000);
    const end = new Date(range.endMs);
    assert.equal(end.getDate(), 2);
    assert.equal(end.getHours(), 0);
    assert.equal(end.getMinutes(), 0);
    assert.equal(range.inferred, true);
});

test("existing explicit event boundaries are preserved", () => {
    const range = calendarEventRange({ deadline: "2026-12-01T11:00:00Z", google_event_start_at: "2026-12-01T09:30:00Z", google_event_end_at: "2026-12-01T10:30:00Z" });
    assert.deepEqual(range, { startMs: Date.parse("2026-12-01T09:30:00Z"), endMs: Date.parse("2026-12-01T10:30:00Z"), inferred: false });
});

test("strict boundaries and minute normalization are supported", () => {
    assert.equal(calendarEventRange({ deadline: "2026-12-01T11:00:00Z", start_at: "2026-12-01T10:00:00Z", is_strict: true })?.inferred, false);
    assert.equal(calendarEventRange({ deadline: "2026-12-01T23:59:59Z" })?.startMs, Date.parse("2026-12-01T23:59:00Z"));
    assert.equal(calendarEventRange({ deadline: "invalid" }), null);
});

test("stored event times override the legacy accountability deadline", () => {
    const event = calendarEventRange({ deadline: "2026-12-01T23:59:00Z", event_start_at: "2026-12-01T09:00:00Z", event_end_at: "2026-12-01T09:01:00Z", google_event_start_at: "2026-12-01T08:00:00Z" });
    assert.deepEqual(event, { startMs: Date.parse("2026-12-01T09:00:00Z"), endMs: Date.parse("2026-12-01T09:01:00Z"), inferred: false });
});

test("calendar model emits editable native events and preserves existing intervals", async () => {
    const { buildWeekModel } = await import("../../src/components/calendar/model");
    const task = { id: "event-1", title: "Read", status: "ACTIVE" as const, deadline: "2026-12-01T23:59:00Z", event_start_at: "2026-12-01T09:00:00Z", event_end_at: "2026-12-01T09:01:00Z", event_color: "brown", is_strict: false, start_at: null, google_sync_for_task: false, google_event_start_at: null, postponed_at: null, recurrence_rule_id: null, daily_rule_timezone: null };
    const data = { tasks: [task], pickerTasks: [], blocks: [],  showPastTasks: true };
    const model = buildWeekModel(data, new Date("2026-11-30T00:00:00Z"), new Date("2026-12-01T08:00:00Z"));
    assert.equal(model.blocks.length, 1);
    assert.equal(model.blocks[0].id, "event:event-1");
    assert.equal(model.blocks[0].color, "brown");
    assert.equal(Date.parse(model.blocks[0].end_at) - Date.parse(model.blocks[0].start_at), 60_000);
    const legacy = { id: "legacy-interval", task_id: task.id, color: "red", recurrence_rule_id: null, occurrence_deadline: null, start_at: "2026-12-01T10:00:00Z", end_at: "2026-12-01T11:00:00Z" };
    const withLegacy = buildWeekModel({ ...data, blocks: [legacy] }, new Date("2026-11-30T00:00:00Z"), new Date("2026-12-01T08:00:00Z"));
    assert.deepEqual(withLegacy.blocks, [legacy]);
});
