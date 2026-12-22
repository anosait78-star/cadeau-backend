/**
 * Orders domain errors (EPIC-11). Thrown by the domain/repository and mapped to
 * the api-conventions error envelope by the application service — so the domain
 * never depends on HTTP.
 */

/** A create carried a duplicate `Idempotency-Key` that is not a replay. */
export class DuplicateOrderError extends Error {
  constructor(readonly field: "idempotencyKey" = "idempotencyKey") {
    super("An order with this idempotency key already exists.");
    this.name = "DuplicateOrderError";
  }
}

/** A referenced row (customer, variant, label, reason, governorate, assignee) is absent. */
export class ReferenceNotFoundError extends Error {
  constructor(readonly field: string) {
    super(`Referenced ${field} does not exist.`);
    this.name = "ReferenceNotFoundError";
  }
}

/** An attempted status transition is not legal in the state machine. */
export class IllegalTransitionError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`Illegal status transition: ${from} → ${to}.`);
    this.name = "IllegalTransitionError";
  }
}

/** A transition that requires a reason (cancel) was attempted without a valid one. */
export class ReasonRequiredError extends Error {
  constructor(readonly field: "reasonId" = "reasonId") {
    super("This transition requires a reason of the matching kind.");
    this.name = "ReasonRequiredError";
  }
}

/** The order has no items and cannot be created / cannot reserve stock. */
export class EmptyOrderError extends Error {
  constructor() {
    super("An order must have at least one item.");
    this.name = "EmptyOrderError";
  }
}

/** One variant that could not be fully reserved for an order. */
export interface StockShortage {
  variantId: string;
  variantName: string;
  productName: string;
  requested: number;
  available: number;
}

/** Reserving stock for an order failed because one or more variants have insufficient stock. */
export class InsufficientStockError extends Error {
  constructor(
    readonly shortages: StockShortage[],
    readonly field: string = "items",
  ) {
    super(InsufficientStockError.buildMessage(shortages));
    this.name = "InsufficientStockError";
  }

  private static buildMessage(shortages: StockShortage[]): string {
    if (shortages.length === 1) {
      const s = shortages[0]!;
      return s.available <= 0
        ? `لا يمكن تغيير حالة الطلب لأن الكمية المتوفرة من "${s.productName} - ${s.variantName}" في المخزون = 0.`
        : `لا يمكن نقل الطلب لأن المخزون غير كافٍ لـ "${s.productName} - ${s.variantName}" (المطلوب ${s.requested}، المتاح ${s.available}).`;
    }
    return `لا يمكن نقل الطلب إلى الحالة التالية لأن المخزون غير كافٍ لـ ${shortages.length} أصناف.`;
  }
}

/** An amount is invalid (e.g. discount exceeds subtotal + shipping, so total < 0). */
export class InvalidAmountError extends Error {
  constructor(readonly field: string) {
    super(`Invalid amount for ${field}.`);
    this.name = "InvalidAmountError";
  }
}

/**
 * The order is past delivery, so its lines are locked (vendor payouts): the
 * vendor's accruals were frozen from them, and any correction now belongs on
 * the vendor's account as a manual adjustment, not on the order.
 */
export class OrderItemsLockedError extends Error {
  constructor(
    readonly status: string,
    readonly field: "items" = "items",
  ) {
    super(
      `لا يمكن تعديل أصناف طلب في حالة "${status}" — أي تصحيح بعد التسليم يكون تسوية على حساب التاجر.`,
    );
    this.name = "OrderItemsLockedError";
  }
}

/** The order already shipped (or closed), so its lines can't change vendor. */
export class TransferNotAllowedError extends Error {
  constructor(readonly field: "status" = "status") {
    super("لا يمكن تحويل المنتج لتاجر آخر بعد شحن الطلب أو إغلاقه.");
    this.name = "TransferNotAllowedError";
  }
}

/** The chosen vendor already has this line. */
export class SameVendorTransferError extends Error {
  constructor(readonly field: "toWarehouseId" = "toWarehouseId") {
    super("المنتج موجود بالفعل عند هذا التاجر.");
    this.name = "SameVendorTransferError";
  }
}

/** A move to a vendor came without the price that vendor is paid. */
export class TransferPriceRequiredError extends Error {
  constructor(readonly field: "unitCostMinor" = "unitCostMinor") {
    super("سعر الجملة عند التاجر الجديد مطلوب.");
    this.name = "TransferPriceRequiredError";
  }
}

/** The supplied `paymentStatus` is inconsistent with `collectedAmount` vs the order total. */
export class PaymentStatusMismatchError extends Error {
  constructor(readonly field: "paymentStatus" = "paymentStatus") {
    super("paymentStatus does not match collectedAmount for this order's total.");
    this.name = "PaymentStatusMismatchError";
  }
}

/** A supplied keyset cursor was malformed. */
export class InvalidListCursorError extends Error {
  constructor() {
    super("The provided cursor is invalid.");
    this.name = "InvalidListCursorError";
  }
}

/** Merge was asked to fold a customer into itself. */
export class InvalidMergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidMergeError";
  }
}

/** Only an order in the `test` status may be deleted (2026-12-02). */
export class OrderNotTestError extends Error {
  constructor(readonly field: "status" = "status") {
    super("Only an order marked as a test can be deleted.");
    this.name = "OrderNotTestError";
  }
}

/** What still points at an order and keeps it from being deleted. */
export type OrderDeleteBlocker = "shipment" | "invoice" | "refund" | "vendor_ledger";

/**
 * A test order something real still points at — a carrier shipment, an
 * invoice, a refund, a vendor-ledger line. Never deleted along with the order:
 * a shipment may be live at the carrier. Undo that first.
 */
export class OrderHasDependentsError extends Error {
  constructor(readonly blocker: OrderDeleteBlocker) {
    super(`This order still has a ${blocker.replace("_", " ")}; remove or cancel it first.`);
    this.name = "OrderHasDependentsError";
  }
}
