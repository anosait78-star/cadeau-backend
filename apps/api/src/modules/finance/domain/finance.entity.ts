/**
 * Finance domain views (EPIC-13, M13.2 — suppliers + purchase orders). The
 * shapes the application layer returns and the presentation layer renders —
 * decoupled from the Prisma row. Money is an integer minor-units `number`
 * (api-conventions §12.1); quantities are whole units.
 */

/** A goods/services supplier. */
export interface SupplierView {
  readonly id: string;
  readonly name: string;
  readonly phone: string | null;
  readonly email: string | null;
  readonly address: string | null;
  readonly taxId: string | null;
  /** Soft-delete flag; `false` means archived. */
  readonly active: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The closed set of purchase-order statuses (mirrors the DB CHECK). */
export const PURCHASE_ORDER_STATUSES = [
  "draft",
  "ordered",
  "partially_received",
  "received",
  "cancelled",
] as const;

/** A purchase-order status. */
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

/** A line on a purchase order: a pinned variant, ordered/received quantity, unit cost. */
export interface PurchaseOrderLineView {
  readonly id: string;
  readonly variantId: string;
  readonly quantityOrdered: number;
  readonly quantityReceived: number;
  readonly unitCost: number;
}

/** A purchase order without its lines (list rendering). */
export interface PurchaseOrderListView {
  readonly id: string;
  readonly number: number;
  readonly supplierId: string;
  readonly status: PurchaseOrderStatus;
  readonly expectedDate: string | null;
  readonly notes: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A purchase order with its lines (detail rendering). */
export interface PurchaseOrderView extends PurchaseOrderListView {
  readonly lines: readonly PurchaseOrderLineView[];
}

/** The outcome of creating a purchase order: the row plus replay status. */
export interface PurchaseOrderWriteResult {
  readonly order: PurchaseOrderView;
  readonly replayed: boolean;
}

/** One line of an atomic receipt. */
export interface PurchaseOrderReceiptLineView {
  readonly id: string;
  readonly poLineId: string;
  readonly quantity: number;
}

/** An atomic receipt against a purchase order. */
export interface PurchaseOrderReceiptView {
  readonly id: string;
  readonly poId: string;
  readonly warehouseId: string;
  readonly receivedAt: string;
  readonly lines: readonly PurchaseOrderReceiptLineView[];
}

/**
 * The full outcome of an atomic receipt: the durable receipt row, the
 * resulting purchase order (status possibly advanced), and whether this was
 * an idempotent **replay** of an earlier request. A replay moved no stock, so
 * the service audits and emits nothing for it.
 */
export interface PurchaseOrderReceiptResult {
  readonly receipt: PurchaseOrderReceiptView;
  readonly order: PurchaseOrderView;
  readonly replayed: boolean;
}

/** A (partial) payment against a purchase order. */
export interface PurchaseOrderPaymentView {
  readonly id: string;
  readonly poId: string;
  readonly amountMinor: number;
  readonly method: string;
  readonly paidAt: string;
}

/** The outcome of recording a payment: the row plus replay status. */
export interface PurchaseOrderPaymentResult {
  readonly payment: PurchaseOrderPaymentView;
  readonly replayed: boolean;
}

// ---- Expenses (M13.3) -------------------------------------------------------

/** A unified, categorized, dated money-out record. */
export interface ExpenseView {
  readonly id: string;
  readonly category: string;
  readonly amountMinor: number;
  readonly incurredAt: string;
  readonly notes: string | null;
  readonly supplierId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The outcome of creating an expense: the row plus replay status. */
export interface ExpenseWriteResult {
  readonly expense: ExpenseView;
  readonly replayed: boolean;
}

// ---- Tax settings (M13.3, D3) ------------------------------------------------

/** The company's one configured VAT rate + registration number. */
export interface TaxSettingsView {
  readonly companyId: string;
  readonly vatRateBps: number;
  readonly vatRegistrationNumber: string | null;
  readonly updatedAt: string;
}

// ---- Invoices (M13.4) --------------------------------------------------------

/** A line item on an invoice (append-only). */
export interface InvoiceLineView {
  readonly id: string;
  readonly description: string;
  readonly quantity: number;
  readonly unitPriceMinor: number;
  readonly lineTotalMinor: number;
}

/** An invoice without its lines (list rendering). */
export interface InvoiceListView {
  readonly id: string;
  readonly number: number;
  readonly orderId: string | null;
  readonly subtotalMinor: number;
  readonly vatMinor: number;
  readonly totalMinor: number;
  readonly vatRateBpsSnapshot: number;
  readonly pdfGeneratedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** An invoice with its lines (detail rendering). */
export interface InvoiceView extends InvoiceListView {
  readonly lines: readonly InvoiceLineView[];
}

/** The outcome of issuing an invoice: the row plus replay status. */
export interface InvoiceWriteResult {
  readonly invoice: InvoiceView;
  readonly replayed: boolean;
}

/** Everything the PDF renderer needs to draw one invoice, gathered read-only. */
export interface InvoicePdfData {
  readonly invoice: InvoiceView;
  readonly companyName: string | null;
  readonly vatRegistrationNumber: string | null;
  /** The order's customer name, when the invoice is order-based. */
  readonly billToName: string | null;
}

// ---- Refunds (M13.4) ---------------------------------------------------------

/** Money out against a prior invoice and/or order. `Idempotency-Key` is mandatory. */
export interface RefundView {
  readonly id: string;
  readonly invoiceId: string | null;
  readonly orderId: string | null;
  readonly amountMinor: number;
  readonly reason: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The outcome of issuing a refund: the row plus replay status. */
export interface RefundWriteResult {
  readonly refund: RefundView;
  readonly replayed: boolean;
}

// ---- Shipping reconciliation (M13.5, D5) --------------------------------------

/** One matched line of a reconciliation: a shipment's statement amount vs. its recorded fee. */
export interface ReconciliationLineView {
  readonly id: string;
  readonly shipmentId: string;
  readonly statementAmountMinor: number;
  readonly shipmentFeeMinor: number;
  readonly varianceMinor: number;
}

/** A reconciled carrier statement batch without its lines (list rendering). */
export interface ReconciliationListView {
  readonly id: string;
  readonly carrier: string;
  readonly statementRef: string;
  readonly periodKey: string;
  readonly totalStatementMinor: number;
  readonly totalFeeMinor: number;
  readonly totalVarianceMinor: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A reconciliation with its matched lines (detail rendering). */
export interface ReconciliationView extends ReconciliationListView {
  readonly lines: readonly ReconciliationLineView[];
}

/** The outcome of creating a reconciliation: the row plus replay status. */
export interface ReconciliationWriteResult {
  readonly reconciliation: ReconciliationView;
  readonly replayed: boolean;
}

// ---- Accounting periods (M13.5, D4) --------------------------------------------

/** The closed set of accounting-period statuses (mirrors the DB CHECK). */
export const ACCOUNTING_PERIOD_STATUSES = ["open", "closed"] as const;

/** An accounting-period status. */
export type AccountingPeriodStatus = (typeof ACCOUNTING_PERIOD_STATUSES)[number];

/** A monthly accounting period (`YYYY-MM`), open or closed. */
export interface AccountingPeriodView {
  readonly id: string;
  readonly periodKey: string;
  readonly status: AccountingPeriodStatus;
  readonly closedAt: string | null;
  readonly closedBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The outcome of closing a period: the row plus replay status (already-closed replay). */
export interface PeriodCloseResult {
  readonly period: AccountingPeriodView;
  readonly replayed: boolean;
}

// ---- Cash center + P&L (M13.5, D6 — computed reads) ----------------------------

/** A computed, read-only cash-center summary over a date range. */
export interface CashCenterReportView {
  readonly collectedMinor: number;
  readonly expensesMinor: number;
  readonly purchaseOrderPaymentsMinor: number;
  /** Vendor payouts confirmed in the range (by confirmation date). */
  readonly vendorPayoutsMinor: number;
  readonly refundsMinor: number;
  readonly shippingFeesMinor: number;
  readonly netCashMinor: number;
}

/** One calendar month's expense total (Africa/Cairo months). */
export interface ExpenseMonthTotalView {
  /** 1–12. */
  readonly month: number;
  readonly totalMinor: number;
}

/** One category's share of a period's expenses. */
export interface ExpenseCategoryTotalView {
  readonly category: string;
  readonly totalMinor: number;
  readonly count: number;
}

/** What the repository aggregates for a year's expense statistics. */
export interface ExpenseSummaryAggregates {
  /** Only the months that have expenses; the service fills the rest. */
  readonly monthly: readonly ExpenseMonthTotalView[];
  /** Largest total first. */
  readonly byCategory: readonly ExpenseCategoryTotalView[];
  readonly current: { readonly totalMinor: number; readonly count: number };
  /** The same window one year earlier. */
  readonly previous: { readonly totalMinor: number; readonly count: number };
}

/** Totals for one window, as the stats cards show them. */
export interface ExpensePeriodTotalsView {
  readonly totalMinor: number;
  readonly count: number;
  /** `totalMinor` over the months elapsed in the year. */
  readonly averageMonthlyMinor: number;
}

/**
 * Expense statistics for one calendar year (Africa/Cairo) — the expenses
 * tab's cards and charts. The current year runs up to now and is compared
 * with the same span of the year before; a past year is whole.
 */
export interface ExpenseSummaryView {
  readonly year: number;
  /** 12 for a past year, the current month number for this year. */
  readonly monthsElapsed: number;
  readonly current: ExpensePeriodTotalsView;
  readonly previous: ExpensePeriodTotalsView;
  /** Always twelve entries, January first. */
  readonly monthly: readonly ExpenseMonthTotalView[];
  readonly byCategory: readonly ExpenseCategoryTotalView[];
}

/** A computed P&L summary over one date range. */
/**
 * One P&L period (2026-12-02). Revenue is recognised when an order becomes
 * READY and reversed — with its cost — in the period it is later cancelled,
 * returned or marked a test; the figures below are already net of those
 * reversals. No invoices are involved.
 */
export interface PnlPeriodView {
  /** Goods sold: subtotal − discount + gift wrap, net of reversals. */
  readonly revenueMinor: number;
  /** Shipping fees charged to customers, net of reversals. */
  readonly shippingRevenueMinor: number;
  /** Revenue (goods + shipping) taken back this period — shown, already netted above. */
  readonly reversalsMinor: number;
  /** What vendors are owed for those orders' lines (wholesale), net, plus manual corrections. */
  readonly vendorDuesMinor: number;
  /** revenue + shipping revenue − vendor dues: what the company itself earned. */
  readonly netRevenueMinor: number;
  /** Cost of the company's own lines (frozen cost snapshots), net. */
  readonly ownCostMinor: number;
  /** vendor dues + own cost. */
  readonly cogsMinor: number;
  /** Carrier cost of shipments booked in the period (cancelled shipments excluded). */
  readonly shippingCostMinor: number;
  /** net revenue − own cost − shipping cost. */
  readonly grossProfitMinor: number;
  readonly expensesMinor: number;
  /** gross profit − expenses. */
  readonly netIncomeMinor: number;
  /** Vendor lines counted at zero because nobody set a wholesale price. */
  readonly unpricedVendorLines: number;
}

/** A computed P&L report, optionally with a comparison period. */
export interface PnlReportView {
  readonly current: PnlPeriodView;
  readonly previous?: PnlPeriodView;
}
