import { afterAll, beforeAll, beforeEach, vi } from "vitest";

// Import this for its effect in a test whose fixtures are days of 2026: the pages leave out the year of a
// day in the current year and show it for any other, so such a test needs a clock that stays in 2026.
// Only Date is replaced (fixed time); timers, promises and database calls run as usual.
const NOW = new Date("2026-12-15T02:00:00Z");
const pin = () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
};
beforeAll(pin);
beforeEach(pin);
afterAll(() => {
  vi.useRealTimers();
});
