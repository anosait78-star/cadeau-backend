import { describe, expect, it } from "vitest";
import { carryOptions, parseItemOptions } from "./order-item-options";

const engraving = [{ label: "الاسم", value: "رانيا" }];

describe("parseItemOptions", () => {
  it("returns stored label/value pairs", () => {
    expect(parseItemOptions(engraving)).toEqual(engraving);
  });

  it.each([null, undefined, "x", {}, [null, 3, { label: "a" }, { label: 1, value: "b" }]])(
    "reads anything else as no options",
    (raw) => {
      expect(parseItemOptions(raw)).toEqual([]);
    },
  );
});

describe("carryOptions", () => {
  // Editing an order's items replaces every row; the shopper's text must not
  // disappear because somebody changed a quantity.
  it("gives a replaced line the options of the line it replaces", () => {
    const next = carryOptions(
      [{ variantId: "v1" }, { variantId: "v2" }],
      [{ variantId: "v1", options: engraving }],
    );
    expect(next).toEqual([{ variantId: "v1", options: engraving }, { variantId: "v2" }]);
  });

  it("matches two lines of the same product in order, one each", () => {
    const second = [{ label: "الاسم", value: "عمر" }];
    const previous = [
      { variantId: "v1", options: engraving },
      { variantId: "v1", options: second },
    ];
    expect(
      carryOptions([{ variantId: "v1" }, { variantId: "v1" }, { variantId: "v1" }], previous),
    ).toEqual([
      { variantId: "v1", options: engraving },
      { variantId: "v1", options: second },
      { variantId: "v1" },
    ]);
  });
});
