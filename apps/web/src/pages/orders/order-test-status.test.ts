import { describe, expect, it } from "vitest";
import { ORDER_STATUSES } from "@/features/orders/orders-api";
import { ar, en } from "@/i18n/dictionaries";
import { TRANSITIONS } from "./orders-row-actions";
import { ORDER_STATUS_TONE } from "./orders-status-tones";

/**
 * `test` (2026-12-02): an order placed only to try the system out. The web
 * mirrors the server's state machine — reachable wherever `cancelled` is
 * (before shipping), terminal, and labelled in both languages.
 */
describe("the test order status", () => {
  it("is one of the order statuses", () => {
    expect(ORDER_STATUSES).toContain("test");
  });

  it("can be chosen from the states that can still be cancelled, and from cancelled itself", () => {
    for (const status of ORDER_STATUSES) {
      const expected = TRANSITIONS[status].includes("cancelled") || status === "cancelled";
      expect(TRANSITIONS[status].includes("test")).toBe(expected);
    }
    expect(TRANSITIONS.shipped).not.toContain("test");
    expect(TRANSITIONS.cancelled).toEqual(["test"]);
  });

  it("is terminal", () => {
    expect(TRANSITIONS.test).toEqual([]);
  });

  it("has a badge tone and a label in both languages", () => {
    expect(ORDER_STATUS_TONE.test).toBeDefined();
    expect(en["orders.status.test"]).toBe("Test");
    expect(ar["orders.status.test"]).toBe("تجريبي");
  });
});
