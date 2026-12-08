import assert from "node:assert/strict";
import test from "node:test";
import { calendarViewRange, calendarViewTitle, shiftCalendarView } from "../../src/lib/calendar/views";

test("day, week, work week, and schedule use the expected local date ranges", () => {
    const anchor = new Date(2026, 11, 1, 16, 40);
    const day = calendarViewRange(anchor, "day");
    assert.equal(day.start.getHours(), 0);
    assert.equal(day.start.getDate(), 1);
    assert.equal(day.end.getDate(), 2);
    const week = calendarViewRange(anchor, "week");
    assert.equal(week.start.getDay(), 1);
    assert.equal(week.start.getDate(), 30);
    assert.equal(week.end.getDate(), 7);
    const work = calendarViewRange(anchor, "five-days");
    assert.equal(work.start.getDay(), 1);
    assert.equal(work.end.getDay(), 6);
    const schedule = calendarViewRange(anchor, "schedule");
    assert.equal(schedule.end.getDate(), 31);
});

test("month includes adjacent days for all six weeks; year includes leap day", () => {
    const month = calendarViewRange(new Date(2026, 11, 1), "month");
    assert.equal(month.start.getDay(), 1);
    assert.equal(month.start.getMonth(), 10);
    assert.equal(month.end.getDate(), 11);
    const year = calendarViewRange(new Date(2028, 5, 1), "year");
    assert.equal(year.start.getMonth(), 0);
    assert.equal(year.end.getFullYear(), 2029);
    assert.equal((year.end.getTime() - year.start.getTime()) / 86400000, 366);
});

test("navigation follows the selected view and stays on calendar boundaries", () => {
    const anchor = new Date(2026, 11, 31);
    assert.equal(shiftCalendarView(anchor, "month", 1).getMonth(), 0);
    assert.equal(shiftCalendarView(anchor, "month", 1).getDate(), 1);
    assert.equal(shiftCalendarView(anchor, "year", 1).getFullYear(), 2027);
    assert.equal(shiftCalendarView(anchor, "day", 1).getDate(), 1);
    assert.equal(calendarViewTitle(anchor, "month"), "December 2026");
    assert.equal(calendarViewTitle(anchor, "year"), "2026");
});
