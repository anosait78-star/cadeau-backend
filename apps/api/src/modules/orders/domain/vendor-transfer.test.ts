import { describe, expect, it } from "vitest";
import { ORDER_STATUSES } from "./order-status";
import { canTransferItems, shouldNotifyVendorsOfTransfer } from "./vendor-transfer";

describe("vendor transfer rules", () => {
  it("allows a transfer only before the order ships", () => {
    expect(ORDER_STATUSES.filter((s) => canTransferItems(s, false))).toEqual([
      "new",
      "confirming",
      "processing",
      "incomplete",
      "ready",
      "postponed",
    ]);
  });

  it("refuses an order postponed after it had shipped", () => {
    expect(canTransferItems("postponed", true)).toBe(false);
  });

  it("notifies vendors only once the order reached them", () => {
    expect(shouldNotifyVendorsOfTransfer("new")).toBe(false);
    expect(shouldNotifyVendorsOfTransfer("confirming")).toBe(false);
    expect(shouldNotifyVendorsOfTransfer("processing")).toBe(true);
    expect(shouldNotifyVendorsOfTransfer("ready")).toBe(true);
  });
});
