import { describe, expect, it } from "vitest";
import { orderCreatorLabel } from "./order-creator";

const t = (key: string): string => `[${key}]`;

describe("orderCreatorLabel", () => {
  it("shows nothing when the API sent no createdBy (caller lacks orders.view_creator)", () => {
    expect(orderCreatorLabel({ source: "staff" }, t)).toBeNull();
  });

  it("names the employee who keyed the order in", () => {
    expect(orderCreatorLabel({ source: "staff", createdBy: { id: "u1", name: "Mona" } }, t)).toBe(
      "Mona",
    );
  });

  it("says the order came from the storefront, never naming the admin", () => {
    expect(orderCreatorLabel({ source: "storefront", createdBy: null }, t)).toBe(
      "[orders.creator.storefront]",
    );
  });

  it("says unknown for an old order with no record", () => {
    expect(orderCreatorLabel({ source: "unknown", createdBy: null }, t)).toBe(
      "[orders.creator.unknown]",
    );
  });

  it("says former member when the employee has left the company", () => {
    expect(orderCreatorLabel({ source: "staff", createdBy: { id: "u1", name: null } }, t)).toBe(
      "[orders.creator.formerMember]",
    );
  });
});
