import type { OrderItemOption } from "./order-item-options";

/** One order line waiting to be prepared, with who prepares it already resolved. */
export interface ProcessingLine {
  readonly orderId: string;
  readonly orderNumber: number;
  readonly variantId: string;
  readonly name: string;
  readonly imageUrl: string | null;
  readonly quantity: number;
  readonly options: readonly OrderItemOption[];
  readonly warehouseId: string | null;
  readonly warehouseName: string | null;
  readonly isVendor: boolean;
}

/** One product a vendor owes, across every order that asks for it. */
export interface ProcessingProductView {
  readonly variantId: string;
  readonly name: string;
  readonly imageUrl: string | null;
  readonly warehouseId: string | null;
  readonly warehouseName: string | null;
  /** False for the company's own warehouse. */
  readonly isVendor: boolean;
  /** Across all of `orders`. */
  readonly quantity: number;
  /** Kept per line, so one shopper's wording never lands on another's order. */
  readonly orders: readonly {
    readonly orderId: string;
    readonly orderNumber: number;
    readonly quantity: number;
    readonly options: readonly OrderItemOption[];
  }[];
}

export interface ProcessingProductsView {
  readonly orderCount: number;
  readonly unitCount: number;
  readonly products: readonly ProcessingProductView[];
}

/**
 * Totals lines by product *and* warehouse: the same product moved to another
 * vendor on one order is a separate thing to prepare. Vendors come in name
 * order, lines with none last.
 */
export function groupProcessingLines(lines: readonly ProcessingLine[]): ProcessingProductsView {
  const groups = new Map<string, ProcessingLine[]>();
  for (const line of lines) {
    const key = `${line.warehouseId ?? ""}:${line.variantId}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [line]);
    else group.push(line);
  }
  const products = [...groups.values()].flatMap((group): ProcessingProductView[] => {
    const first = group[0];
    if (first === undefined) return [];
    const { variantId, name, imageUrl, warehouseId, warehouseName, isVendor } = first;
    return [
      {
        variantId,
        name,
        imageUrl,
        warehouseId,
        warehouseName,
        isVendor,
        quantity: group.reduce((sum, l) => sum + l.quantity, 0),
        orders: group.map(({ orderId, orderNumber, quantity, options }) => ({
          orderId,
          orderNumber,
          quantity,
          options,
        })),
      },
    ];
  });
  products.sort((a, b) => {
    if ((a.warehouseName === null) !== (b.warehouseName === null)) {
      return a.warehouseName === null ? 1 : -1;
    }
    return (
      (a.warehouseName ?? "").localeCompare(b.warehouseName ?? "", "ar") ||
      (a.warehouseId ?? "").localeCompare(b.warehouseId ?? "") ||
      a.name.localeCompare(b.name, "ar")
    );
  });
  return {
    orderCount: new Set(lines.map((l) => l.orderId)).size,
    unitCount: lines.reduce((sum, l) => sum + l.quantity, 0),
    products,
  };
}
