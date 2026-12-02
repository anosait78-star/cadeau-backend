import { describe, expect, it } from "vitest";
import {
  canTransition,
  derivePaymentStatus,
  isConsistentPaymentStatus,
  isValidFollowUpState,
  isValidStatus,
  nextStates,
  NON_COUNTING_STATUSES,
  ORDER_STATUSES,
  requiresReason,
  stockEffectOf,
} from "./order-status";

describe("the test status (an order used to try the system out)", () => {
  it("can be reached from every state that can still be cancelled — before shipping", () => {
    for (const from of [
      "new",
      "confirming",
      "processing",
      "incomplete",
      "ready",
      "postponed",
    ] as const) {
      expect(canTransition(from, "test")).toBe(true);
    }
  });

  it("can also be reached from cancelled — a cancelled order that was only ever a test", () => {
    expect(canTransition("cancelled", "test")).toBe(true);
    // …and nothing else leaves cancelled: it stays terminal for real states.
    expect(nextStates("cancelled")).toEqual(["test"]);
    // Stock was already released at cancellation.
    expect(stockEffectOf("cancelled", "test")).toBe("none");
  });

  it("cannot be reached once the order has shipped, so nothing real is undone", () => {
    for (const from of ["shipped", "delivered", "completed", "returned", "exchanged"] as const) {
      expect(canTransition(from, "test")).toBe(false);
    }
  });

  it("is terminal, like cancelled", () => {
    expect(nextStates("test")).toEqual([]);
  });

  it("gives reserved stock back, exactly like a cancellation", () => {
    expect(stockEffectOf("processing", "test")).toBe("release");
    expect(stockEffectOf("ready", "test")).toBe("release");
    expect(stockEffectOf("new", "test")).toBe("none");
  });

  it("needs no cancel reason", () => {
    expect(requiresReason("test")).toBe(false);
  });

  it("is one of the statuses that never count — with cancelled and returned", () => {
    expect(NON_COUNTING_STATUSES).toEqual(["cancelled", "returned", "test"]);
  });
});

describe("order state machine", () => {
  it("recognizes the 13 lifecycle states, test included", () => {
    expect(ORDER_STATUSES).toHaveLength(13);
    expect(isValidStatus("test")).toBe(true);
    expect(isValidStatus("processing")).toBe(true);
    expect(isValidStatus("nope")).toBe(false);
  });

  it("recognizes follow-up states", () => {
    expect(isValidFollowUpState("none")).toBe(true);
    expect(isValidFollowUpState("no_answer")).toBe(true);
    expect(isValidFollowUpState("shipped")).toBe(false);
  });

  it("allows only the default legal transitions", () => {
    expect(canTransition("new", "processing")).toBe(true);
    expect(canTransition("ready", "shipped")).toBe(true);
    expect(canTransition("shipped", "delivered")).toBe(true);
    expect(canTransition("delivered", "completed")).toBe(true);
    // Illegal jumps.
    expect(canTransition("new", "delivered")).toBe(false);
    expect(canTransition("new", "completed")).toBe(false);
  });

  it("treats exchanged as terminal, and cancelled as terminal for every real state", () => {
    // Cancelled may only be re-labelled a test (2026-12-02), never revived.
    expect(nextStates("cancelled")).toEqual(["test"]);
    expect(nextStates("exchanged")).toHaveLength(0);
  });

  it("classifies stock side effects", () => {
    // Entering processing from a non-reserving state reserves.
    expect(stockEffectOf("confirming", "processing")).toBe("reserve");
    expect(stockEffectOf("new", "processing")).toBe("reserve");
    // Moving between reserving states does NOT re-reserve.
    expect(stockEffectOf("postponed", "processing")).toBe("none");
    // Shipping decrements on-hand.
    expect(stockEffectOf("ready", "shipped")).toBe("ship");
    // Pre-ship cancel/return releases the held reservation.
    expect(stockEffectOf("processing", "cancelled")).toBe("release");
    expect(stockEffectOf("ready", "returned")).toBe("release");
    // Cancelling a fresh order holds nothing to release.
    expect(stockEffectOf("new", "cancelled")).toBe("none");
  });

  it("requires a reason only for cancel", () => {
    expect(requiresReason("cancelled")).toBe(true);
    expect(requiresReason("processing")).toBe(false);
  });

  it("derives the payment status from collected vs total", () => {
    expect(derivePaymentStatus(0, 1000)).toBe("unpaid");
    expect(derivePaymentStatus(400, 1000)).toBe("partial");
    expect(derivePaymentStatus(1000, 1000)).toBe("paid");
    expect(derivePaymentStatus(1200, 1000)).toBe("paid");
  });

  describe("isConsistentPaymentStatus", () => {
    it("accepts each status paired with a matching collectedAmount", () => {
      expect(isConsistentPaymentStatus("unpaid", 0, 1000)).toBe(true);
      expect(isConsistentPaymentStatus("partial", 400, 1000)).toBe(true);
      expect(isConsistentPaymentStatus("paid", 1000, 1000)).toBe(true);
    });

    it("rejects a status that doesn't match the derived one", () => {
      expect(isConsistentPaymentStatus("paid", 400, 1000)).toBe(false);
      expect(isConsistentPaymentStatus("unpaid", 400, 1000)).toBe(false);
      expect(isConsistentPaymentStatus("partial", 0, 1000)).toBe(false);
      expect(isConsistentPaymentStatus("partial", 1000, 1000)).toBe(false);
    });
  });
});
