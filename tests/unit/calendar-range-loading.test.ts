import test from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadCalendarRange } from "../../src/lib/calendar/service";

function rangeDatabase() {
    const pages: Array<[number, number]> = [];
    const rows = Array.from({ length: 1001 }, (_, index) => ({
        id: `event-${index}`, title: `Event ${index}`, status: "ACTIVE", deadline: "2028-06-01T23:59:00Z", event_start_at: "2028-06-01T09:00:00Z", event_end_at: "2028-06-01T09:01:00Z", event_color: null,
        is_strict: false, start_at: null, google_sync_for_task: false, google_event_start_at: null, google_event_end_at: null, postponed_at: null, recurrence_rule_id: null,
    }));
    const db = { async rpc() { return { data:0,error:null }; }, from(table: string) {
        let columns = "";
        const chain = {
            select(value: string) { columns = value; return chain; },
            eq() { return chain; }, neq() { return chain; }, lt() { return chain; }, gt() { return chain; }, gte() { return chain; }, is() { return chain; }, not() { return chain; }, in() { return chain; }, order() { return chain; },
            async range(from: number, to: number) {
                if (table === "tasks" && columns.startsWith("id, title")) { pages.push([from, to]); return { data: rows.slice(from, to + 1), error: null }; }
                return { data: [], error: null };
            },
            async limit() { return { data: [], error: null }; },
            async maybeSingle() { return { data: { show_past_tasks: true }, error: null }; },
            then(resolve: (result: { data: unknown[]; error: null }) => unknown) { return Promise.resolve({ data: [], error: null }).then(resolve); },
        };
        return chain;
    } } as unknown as SupabaseClient;
    return { db, pages };
}

test("year view paginates past the first thousand events", async () => {
    const { db, pages } = rangeDatabase();
    const result = await loadCalendarRange(db, "owner", "2028-01-01T00:00:00Z", "2029-01-01T00:00:00Z");
    assert.equal(result.error, undefined);
    assert.equal(result.data?.tasks.length, 1001);
    assert.deepEqual(pages, [[0, 499], [500, 999], [1000, 1499]]);
});

test("calendar range remains bounded when clients request more than a year", async () => {
    const { db, pages } = rangeDatabase();
    const result = await loadCalendarRange(db, "owner", "2028-01-01T00:00:00Z", "2030-01-01T00:00:00Z");
    assert.match(result.error ?? "", /Invalid calendar range/);
    assert.equal(pages.length, 0);
});
