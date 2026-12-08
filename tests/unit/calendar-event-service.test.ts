import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { updateEventRangeForUser } from "../../src/lib/calendar/service";

const baseline = { id: "event", status: "ACTIVE", is_strict: false, deadline: "2030-01-02T23:59:00Z", event_end_at: "2030-01-02T10:00:00Z", google_sync_for_task: false };
function database(event: typeof baseline | null) {
    const writes: Record<string, unknown>[] = [];
    const filters: Array<[string, unknown]> = [];
    let updating = false;
    const chain = {
        select() { return chain; },
        eq(field: string, value: unknown) { filters.push([field, value]); return chain; },
        update(value: Record<string, unknown>) { writes.push(value); updating = true; return chain; },
        async maybeSingle() { return { data: updating ? { id: "event" } : event, error: null }; },
    };
    return { client: { from: () => chain } as unknown as SupabaseClient, writes, filters };
}

test("one-minute scheduling saves only event boundaries and scopes reads and writes to the owner", async () => {
    const db = database(baseline);
    const result = await updateEventRangeForUser(db.client, "owner", "event", "2030-01-02T09:00:00Z", "2030-01-02T09:01:00Z");
    assert.deepEqual(result, {});
    assert.deepEqual(db.writes, [{ event_start_at: "2030-01-02T09:00:00.000Z", event_end_at: "2030-01-02T09:01:00.000Z" }]);
    assert.equal(db.filters.filter(([key, value]) => key === "user_id" && value === "owner").length, 2);
    assert.ok(!("deadline" in db.writes[0]));
    assert.ok(!("status" in db.writes[0]));
});

test("strict and completed events cannot be moved; deadlines cannot be bypassed", async () => {
    for (const event of [{ ...baseline, is_strict: true }, { ...baseline, status: "ACCEPTED" }, { ...baseline, deadline: "2030-01-02T08:00:00Z", event_end_at: "2030-01-02T08:01:00Z" }]) {
        const db = database(event);
        assert.ok((await updateEventRangeForUser(db.client, "owner", "event", "2030-01-02T09:00:00Z", "2030-01-02T09:01:00Z")).error);
        assert.equal(db.writes.length, 0);
    }
});

test("deadline-minute events can keep their one-minute extension through midnight", async () => {
    const db = database({ ...baseline, event_end_at: "2030-01-03T00:00:00Z" });
    assert.deepEqual(await updateEventRangeForUser(db.client, "owner", "event", "2030-01-02T23:59:00Z", "2030-01-03T00:00:00Z"), {});
});

test("Google-synced events update legacy sync boundaries without enabling sync for other events", async () => {
    const db = database({ ...baseline, google_sync_for_task: true });
    assert.deepEqual(await updateEventRangeForUser(db.client, "owner", "event", "2030-01-02T09:00:00Z", "2030-01-02T09:01:00Z"), {});
    assert.equal(db.writes[0].google_event_start_at, db.writes[0].event_start_at);
    assert.equal(db.writes[0].google_event_end_at, db.writes[0].event_end_at);
    assert.ok(!("google_sync_for_task" in db.writes[0]));
});
