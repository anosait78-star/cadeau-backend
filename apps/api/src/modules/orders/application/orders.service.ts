import { HttpStatus, Inject, Injectable } from "@nestjs/common";
import type { KeysetPage } from "@cadeau/database";
import { AccessResolverService } from "../../../shared/access/access-resolver.service";
import { can } from "../../../shared/access/capabilities";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import { eventActorId } from "../../../shared/auth/system-principal";
import { AppErrors, AppException } from "../../../shared/errors/app-exception";
import { withErrorMapping } from "../../../shared/errors/with-error-mapping";
import { EVENT_BUS, type EventBusPort } from "../../../shared/events/event-bus.port";
import type {
  OrdersIngestionUpdateInput,
  StorefrontCancelOutcome,
} from "../../../shared/contracts/orders-ingestion.port";
import {
  PRODUCTS_CATALOG,
  type ProductsCatalogPort,
  type WholesaleCostResult,
} from "../../../shared/contracts/products-catalog.port";
import { CLOCK, type Clock } from "../../../shared/time/clock";
import type {
  BulkItemResult,
  OrderActivityView,
  OrderListView,
  OrderVendorGroupView,
  OrderView,
  StatusChangeResult,
} from "../domain/order.entity";
import { canTransition, type OrderStatus } from "../domain/order-status";
import {
  canOverrideVendorGroupStatus,
  canVendorAdvance,
  isValidVendorGroupStatus,
  type VendorGroupStatus,
} from "../domain/vendor-group-status";
import type {
  OrderItemVendorsView,
  TransferItemInput,
  TransferOptionsView,
} from "../domain/vendor-transfer";
import { IMPORT_MAX_ROWS, mapImport, parseCsv, type ImportMapping } from "../domain/csv-import";
import type { ProcessingProductsView } from "../domain/processing-products";
import { parsePaste, type ParsedDraft } from "../domain/smart-paste";
import {
  parseOrderListQuery,
  type ParsedOrderListQuery,
  type RawOrderListQuery,
} from "../domain/list-query";
import { ORDERS_AUDIT, type OrdersAuditPort } from "../domain/orders-audit.port";
import {
  ORDERS_REPOSITORY,
  type CreateOrderInput,
  type OrdersRepositoryPort,
  type TransitionInput,
  type UpdateOrderInput,
  type WriteActor,
} from "../domain/orders-repository.port";
import {
  DuplicateOrderError,
  EmptyOrderError,
  IllegalTransitionError,
  InsufficientStockError,
  InvalidAmountError,
  InvalidListCursorError,
  OrderItemsLockedError,
  PaymentStatusMismatchError,
  ReasonRequiredError,
  ReferenceNotFoundError,
  OrderHasDependentsError,
  OrderNotTestError,
  SameVendorTransferError,
  TransferNotAllowedError,
  TransferPriceRequiredError,
} from "../domain/orders.errors";

/** The feature that must be enabled for orders to auto-couple with stock (D2). */
const INVENTORY_FEATURE = "inventory";
/** Server-side cap on ids per monthly-numbers request (the web client batches at 50). */
const MONTHLY_NUMBERS_MAX_IDS = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One row's outcome in a CSV import (atomic per row). */
export interface ImportResult {
  readonly row: number;
  readonly ok: boolean;
  readonly orderId?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

/** A status transition request as it reaches the service (before feature-gating). */
export interface TransitionCommand {
  readonly toStatus: OrderStatus;
  readonly reasonId?: string | null;
  readonly note?: string | null;
}

/**
 * Orchestrates the orders module (EPIC-11). It enforces the tenant scope,
 * resolves whether stock coupling applies (the company's `inventory` feature,
 * decision D2), delegates persistence to the repository, and on every write
 * records a durable audit row and emits the matching `order.*` / `payment.*`
 * event. An idempotent replay writes nothing (no audit, no event). Access is
 * gated by the controller's `@RequireCapability`; this service assumes an
 * authorized caller.
 */
@Injectable()
export class OrdersService {
  constructor(
    @Inject(ORDERS_REPOSITORY) private readonly repo: OrdersRepositoryPort,
    @Inject(ORDERS_AUDIT) private readonly audit: OrdersAuditPort,
    @Inject(EVENT_BUS) private readonly events: EventBusPort,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessResolverService,
    @Inject(PRODUCTS_CATALOG) private readonly products: ProductsCatalogPort,
  ) {}

  async list(
    principal: RequestPrincipal,
    rawQuery: RawOrderListQuery,
  ): Promise<KeysetPage<OrderListView>> {
    const companyId = this.requireTenant(principal);
    const query = await this.scopeToOwnOrders(principal, this.parseQuery(rawQuery));
    const page = await withErrorMapping(
      () => this.repo.list(companyId, query),
      (error) => this.mapError(error),
    );
    return { ...page, data: await this.withCreators(principal, page.data) };
  }

  /**
   * Adds `createdBy` — who keyed each order in — for a caller holding
   * `orders.view_creator` (managers), resolving every name in one read.
   * Anyone else gets the views back untouched, with no `createdBy` at all.
   * A storefront order names nobody: its `created_by` is the connection's
   * admin as a system attribution, not a person who entered it.
   *
   * Called for the HTTP reads/writes only (here and from the controller),
   * never on the storefront paths, whose system principal has no caps to ask.
   */
  async withCreators<T extends OrderListView>(
    principal: RequestPrincipal,
    views: readonly T[],
  ): Promise<T[]> {
    const caps = await this.access.resolve(principal);
    if (!can(caps, { permission: "orders.view_creator" })) return [...views];
    const shown = (v: T): string | null => (v.source === "staff" ? v.createdById : null);
    const ids = [...new Set(views.map(shown).filter((id): id is string => id !== null))];
    const names =
      ids.length === 0 ? {} : await this.repo.creatorNames(this.requireTenant(principal), ids);
    return views.map((v) => {
      const id = shown(v);
      return { ...v, createdBy: id === null ? null : { id, name: names[id] ?? null } };
    });
  }

  /** {@link withCreators} for a single order. */
  async withCreator<T extends OrderListView>(principal: RequestPrincipal, view: T): Promise<T> {
    const [decorated] = await this.withCreators(principal, [view]);
    return decorated ?? view;
  }

  async statusCounts(
    principal: RequestPrincipal,
    rawQuery: RawOrderListQuery,
  ): Promise<Record<OrderStatus, number>> {
    const companyId = this.requireTenant(principal);
    const query = await this.scopeToOwnOrders(principal, this.parseQuery(rawQuery));
    return this.repo.statusCounts(companyId, query);
  }

  /**
   * {@link OrdersRepositoryPort.monthlyNumbers}, limited to the orders this
   * caller may see — the same rule as {@link getOne}. The numbers are
   * company-wide by design (see the port); what is scoped is only WHICH
   * orders a restricted user may ask about. Unknown or invisible ids are
   * simply left out, never an error: the board treats the whole thing as a
   * best-effort display detail.
   */
  async monthlyNumbers(
    principal: RequestPrincipal,
    rawIds: string | undefined,
  ): Promise<Record<string, number>> {
    const companyId = this.requireTenant(principal);
    const ids = [
      ...new Set(
        (rawIds ?? "")
          .split(",")
          .map((id) => id.trim())
          .filter((id) => id.length > 0),
      ),
    ];
    if (ids.length > MONTHLY_NUMBERS_MAX_IDS) {
      throw AppErrors.badRequest(`At most ${MONTHLY_NUMBERS_MAX_IDS} ids per request.`);
    }
    if (ids.some((id) => !UUID_PATTERN.test(id))) {
      throw AppErrors.badRequest("ids must be a comma-separated list of UUIDs.");
    }
    if (ids.length === 0) return {};
    const rows = await this.repo.monthlyNumbers(companyId, ids);
    const seesAll = await this.canSeeAllOrders(principal);
    const numbers: Record<string, number> = {};
    for (const row of rows) {
      if (seesAll || row.assigneeId === principal.userId) numbers[row.id] = row.monthlyNumber;
    }
    return numbers;
  }

  async getOne(principal: RequestPrincipal, id: string): Promise<OrderView> {
    const companyId = this.requireTenant(principal);
    const order = await this.repo.findById(companyId, id);
    if (order === null) throw AppErrors.notFound("Order not found.");
    await this.assertVisible(principal, order);
    return this.withCreator(principal, order);
  }

  /**
   * Permanently deletes a `test` order (2026-12-02). Gated by
   * `orders.delete_test` at the controller. Checks the status up front for
   * a clear 422 (the repository re-checks it under the row lock), and writes
   * an audit row carrying the order's number and customer, since the order
   * itself is gone afterwards.
   */
  async deleteTestOrder(principal: RequestPrincipal, id: string): Promise<void> {
    const companyId = this.requireTenant(principal);
    const order = await this.repo.findById(companyId, id);
    if (order === null) throw AppErrors.notFound("Order not found.");
    await this.assertVisible(principal, order);
    if (order.status !== "test") throw this.mapError(new OrderNotTestError());

    const deleted = await withErrorMapping(
      () => this.repo.deleteTestOrder({ companyId, actorId: principal.userId }, id),
      (error) => this.mapError(error),
    );
    if (!deleted) throw AppErrors.notFound("Order not found.");

    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "order.deleted",
      entityType: "order",
      entityId: id,
      changes: {
        orderNumber: order.orderNumber,
        customerName: order.customerName,
        total: order.total,
      },
    });
  }

  async create(
    principal: RequestPrincipal,
    data: CreateOrderInput,
  ): Promise<{ order: OrderView; replayed: boolean }> {
    const companyId = this.requireTenant(principal);
    const actor: WriteActor = { companyId, actorId: principal.userId };

    const result = await withErrorMapping(
      () => this.repo.create(actor, data),
      (error) => this.mapError(error),
    );

    if (!result.replayed) {
      await this.audit.record({
        companyId,
        actorId: principal.userId,
        action: "order.created",
        entityType: "order",
        entityId: result.order.id,
        changes: { orderNumber: result.order.orderNumber, itemCount: result.order.items.length },
      });
      await this.events.publish({
        type: "order.created",
        companyId,
        actorId: eventActorId(principal),
        occurredAt: this.clock.now(),
        payload: { orderId: result.order.id },
      });
    }
    return result;
  }

  async update(
    principal: RequestPrincipal,
    id: string,
    data: UpdateOrderInput,
  ): Promise<OrderView> {
    const companyId = this.requireTenant(principal);
    // Read the prior collected amount so we know whether money was collected.
    const before = await this.repo.findById(companyId, id);
    if (before === null) throw AppErrors.notFound("Order not found.");
    await this.assertVisible(principal, before);

    const order: OrderView | null = await withErrorMapping(
      () => this.repo.update({ companyId, actorId: principal.userId }, id, data),
      (error) => this.mapError(error),
    );
    if (order === null) throw AppErrors.notFound("Order not found.");

    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "order.updated",
      entityType: "order",
      entityId: order.id,
      changes: { fields: Object.keys(data).sort() },
    });

    await this.recordPaymentCollected(
      principal,
      order.id,
      order.collectedAmount - before.collectedAmount,
    );
    return order;
  }

  /**
   * {@link OrdersIngestionPort.updateForStorefront} — a later storefront event
   * (`order.updated`) re-syncing payment/gift-wrap/shipping onto an
   * already-ingested order. A thin, differently-shaped wrapper over
   * {@link update} (same audit + `payment.collected` event path); named
   * distinctly because `update`'s own signature is the orders controller's
   * public contract.
   */
  async updateForStorefront(
    principal: RequestPrincipal,
    id: string,
    data: OrdersIngestionUpdateInput,
  ): Promise<{ order: { id: string } }> {
    const order = await this.update(principal, id, data);
    return { order: { id: order.id } };
  }

  /**
   * {@link OrdersIngestionPort.cancelForStorefront} — the storefront itself
   * reports this order cancelled/failed. Reuses {@link transition} for its
   * audit trail + stock-release side effects.
   *
   * A `reasonId` is mandatory, not optional garnish: `requiresReason` makes
   * the repository reject any cancel without a `cancel`-kind reason. The
   * original version of this method passed none and wrapped the call in a
   * bare `catch {}`, so *every* storefront cancellation threw
   * `ReasonRequiredError` and was silently discarded — orders cancelled by
   * the customer stayed active in the CRM with no trace anywhere
   * (2026-09-12 incident). Hence both halves of the fix: supply the reserved
   * reason, and drop the blanket `catch` in favour of asking the state
   * machine up front whether cancelling is legal at all — the one outcome
   * that is genuinely expected (an already-shipped order) is now *reported*
   * to the caller as `skipped` instead of vanishing, and anything else
   * throws.
   */
  async cancelForStorefront(
    principal: RequestPrincipal,
    id: string,
  ): Promise<StorefrontCancelOutcome> {
    const companyId = this.requireTenant(principal);
    const current = await this.repo.findById(companyId, id);
    if (current === null) return { status: "skipped", reason: "Order not found." };
    if (current.status === "cancelled") return { status: "cancelled" };
    // Asked of the state machine directly rather than inferred from a thrown
    // error: `transition` maps domain errors into `AppException`s, and
    // string-matching those is exactly the kind of catch-all that hid this
    // bug. Everything that still throws below is genuinely unexpected and
    // must surface.
    if (!canTransition(current.status, "cancelled")) {
      return {
        status: "skipped",
        reason: `Cancelling is not a legal transition from "${current.status}".`,
      };
    }
    // The shop's own payment state is not the whole story: a bank transfer is
    // recorded here, never there, so the shop times the order out as "unpaid"
    // an hour later. Order 305 (2026-12-25) was cancelled that way with its
    // full price collected. Money on the order means a person decides.
    if (current.collectedAmount > 0) {
      const first = await this.repo.recordStorefrontCancelHeld(
        { companyId, actorId: principal.userId },
        id,
      );
      if (first) {
        await this.events.publish({
          type: "order.storefront_cancel_held",
          companyId,
          actorId: eventActorId(principal),
          occurredAt: this.clock.now(),
          payload: { orderId: id, collectedMinor: current.collectedAmount },
        });
      }
      return {
        status: "skipped",
        reason: "The order has a collected payment; left for staff to review.",
      };
    }
    const reasonId = await this.repo.ensureStorefrontCancelReasonId(companyId);
    await this.transition(principal, id, {
      toStatus: "cancelled",
      reasonId,
      note: "Cancelled on the storefront.",
    });
    return { status: "cancelled" };
  }

  async transition(
    principal: RequestPrincipal,
    id: string,
    command: TransitionCommand,
  ): Promise<OrderView> {
    const companyId = this.requireTenant(principal);
    const before = await this.repo.findById(companyId, id);
    if (before === null) throw AppErrors.notFound("Order not found.");
    await this.assertVisible(principal, before);
    const input = await this.toTransitionInput(principal, command);

    const change: StatusChangeResult | null = await withErrorMapping(
      () => this.repo.transition({ companyId, actorId: principal.userId }, id, input),
      (error) => this.mapError(error),
    );
    if (change === null) throw AppErrors.notFound("Order not found.");

    await this.recordTransition(principal, change);
    return change.order;
  }

  async assign(
    principal: RequestPrincipal,
    id: string,
    assigneeId: string | null,
  ): Promise<OrderView> {
    const companyId = this.requireTenant(principal);
    const order: OrderView | null = await withErrorMapping(
      () => this.repo.assign({ companyId, actorId: principal.userId }, id, assigneeId),
      (error) => this.mapError(error),
    );
    if (order === null) throw AppErrors.notFound("Order not found.");
    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "order.assigned",
      entityType: "order",
      entityId: order.id,
      changes: { assigneeId },
    });
    await this.events.publish({
      type: "order.assigned",
      companyId,
      actorId: eventActorId(principal),
      occurredAt: this.clock.now(),
      payload: { orderId: order.id, assigneeId },
    });
    return order;
  }

  async bulkTransition(
    principal: RequestPrincipal,
    ids: readonly string[],
    command: TransitionCommand,
  ): Promise<readonly BulkItemResult[]> {
    const companyId = this.requireTenant(principal);
    const input = await this.toTransitionInput(principal, command);
    const { allowedIds, deniedResults } = await this.partitionByVisibility(
      principal,
      companyId,
      ids,
    );
    const { results, changes } = await this.repo.bulkTransition(
      { companyId, actorId: principal.userId },
      allowedIds,
      input,
    );
    for (const change of changes) await this.recordTransition(principal, change);
    return [...results, ...deniedResults];
  }

  async bulkAssign(
    principal: RequestPrincipal,
    ids: readonly string[],
    assigneeId: string | null,
  ): Promise<readonly BulkItemResult[]> {
    const companyId = this.requireTenant(principal);
    const results = await this.repo.bulkAssign(
      { companyId, actorId: principal.userId },
      ids,
      assigneeId,
    );
    for (const result of results) {
      if (!result.ok) continue;
      await this.audit.record({
        companyId,
        actorId: principal.userId,
        action: "order.assigned",
        entityType: "order",
        entityId: result.orderId,
        changes: { assigneeId },
      });
      await this.events.publish({
        type: "order.assigned",
        companyId,
        actorId: eventActorId(principal),
        occurredAt: this.clock.now(),
        payload: { orderId: result.orderId, assigneeId },
      });
    }
    return results;
  }

  /**
   * Deterministic smart-paste (ADR-0004): turn pasted text into draft fields. No
   * persistence, no AI — a pure transform behind an authenticated, gated route.
   */
  parse(principal: RequestPrincipal, text: string): ParsedDraft {
    this.requireTenant(principal);
    return parsePaste(text);
  }

  /**
   * Import orders from CSV with an explicit column mapping. Each mapped row
   * becomes one order (atomic per row); the response reports a per-row result, so
   * one bad row never fails the others. Capped at {@link IMPORT_MAX_ROWS}.
   */
  async importOrders(
    principal: RequestPrincipal,
    csv: string,
    mapping: ImportMapping,
  ): Promise<{ results: ImportResult[] }> {
    this.requireTenant(principal);
    const { rows, errors } = mapImport(parseCsv(csv), mapping);
    if (rows.length > IMPORT_MAX_ROWS) {
      throw AppErrors.badRequest(`Import exceeds the ${IMPORT_MAX_ROWS}-row limit.`);
    }

    const results: ImportResult[] = errors.map((e) => ({
      row: e.row,
      ok: false,
      error: { code: "UNPROCESSABLE_ENTITY", message: e.message },
    }));

    for (const row of rows) {
      try {
        const { order } = await this.create(principal, {
          customerId: row.customerId,
          items: [{ variantId: row.variantId, quantity: row.quantity, price: row.price }],
          shippingFee: row.shippingFee,
          discount: row.discount,
        });
        results.push({ row: row.row, ok: true, orderId: order.id });
      } catch (error) {
        results.push({ row: row.row, ok: false, error: this.toImportError(error) });
      }
    }
    results.sort((a, b) => a.row - b.row);
    return { results };
  }

  async listActivity(
    principal: RequestPrincipal,
    orderId: string,
    limit: string | undefined,
    cursor: string | undefined,
  ): Promise<KeysetPage<OrderActivityView>> {
    const companyId = this.requireTenant(principal);
    const page = await this.repo.listActivity(
      companyId,
      orderId,
      limit !== undefined ? Number(limit) : undefined,
      cursor,
    );
    if (page === null) throw AppErrors.notFound("Order not found.");
    return page;
  }

  /**
   * The order's vendor groups (Vendor Accounts, Phase 2) — a read-through
   * materialization of its items' existing `warehouseId` routing, grouped by
   * warehouse. Same visibility rule as {@link getOne} (404, never leak
   * existence, to a caller who can't see all orders and isn't the assignee).
   * Purely additive: no audit record, no event — this is not a business
   * action, just a computed view over data that already exists. Does not
   * touch order status/transition in any way.
   */
  async listVendorGroups(
    principal: RequestPrincipal,
    orderId: string,
  ): Promise<OrderVendorGroupView[]> {
    const companyId = this.requireTenant(principal);
    const order = await this.repo.findById(companyId, orderId);
    if (order === null) throw AppErrors.notFound("Order not found.");
    await this.assertVisible(principal, order);
    return this.repo.listVendorGroups({ companyId, actorId: principal.userId }, orderId);
  }

  // ---- Vendor Accounts, Phase 3 — vendor self-service surface --------------
  // Reached only from `VendorOrderGroupsController`, which carries no
  // `AccessGuard`/`@RequireCapability` (a vendor holds none of
  // `orders.read`/`orders.manage`/`orders.assign` — Phase 1's `vendor`
  // template is `inventory.read` only). Authorization here is entirely
  // ownership-based: the caller's own active `role = "vendor"` membership and
  // its `warehouseId`, resolved fresh on every call, exactly like
  // `InventoryService`'s warehouse scoping (Phase 1).

  /**
   * The caller's own vendor groups, across every order, newest first. A
   * caller with no active `role = "vendor"` membership gets an empty list,
   * not an error — mirrors the "quietly nothing" shape used elsewhere for an
   * unscoped-but-empty read rather than surfacing an internal distinction.
   */
  async listMyVendorGroups(principal: RequestPrincipal): Promise<OrderVendorGroupView[]> {
    const companyId = this.requireTenant(principal);
    const warehouseId = await this.repo.findVendorWarehouseId(companyId, principal.userId);
    if (warehouseId === null) return [];
    return this.repo.listVendorGroupsForWarehouse(companyId, warehouseId);
  }

  /**
   * Advance one of the caller's own vendor groups forward along
   * `new → processing → ready → delivered`, any distance ahead: a vendor who
   * packed and handed over an order in one go sets `"delivered"` directly
   * rather than clicking through the states they already passed. Backward is
   * still closed to them — that is {@link overrideVendorGroupStatus}'s job.
   *
   * 404s (never leaks existence) when the caller isn't an active vendor, or
   * the group belongs to a different warehouse than theirs — same convention
   * as `getOne`. A backward or no-op target maps to `422` via the existing
   * `IllegalTransitionError` → `mapError` path, reused as-is. A concurrent
   * double-submit that already moved the group past `fromStatus` is a `409`
   * (nothing to apply twice).
   */
  async updateMyVendorGroupStatus(
    principal: RequestPrincipal,
    groupId: string,
    toStatus: string,
  ): Promise<OrderVendorGroupView> {
    const companyId = this.requireTenant(principal);
    const warehouseId = await this.repo.findVendorWarehouseId(companyId, principal.userId);
    if (warehouseId === null) throw AppErrors.notFound("Vendor group not found.");

    const group = await this.repo.findVendorGroupById(companyId, groupId);
    if (group === null || group.warehouseId !== warehouseId) {
      throw AppErrors.notFound("Vendor group not found.");
    }
    if (!isValidVendorGroupStatus(toStatus)) {
      throw AppErrors.validation("Request validation failed", [
        { field: "toStatus", messages: ["toStatus is not a recognized vendor group status."] },
      ]);
    }
    const from = group.status as VendorGroupStatus;
    if (!isValidVendorGroupStatus(from) || !canVendorAdvance(from, toStatus)) {
      throw this.mapError(new IllegalTransitionError(group.status, toStatus));
    }

    const updated = await this.repo.updateVendorGroupStatus(
      { companyId, actorId: principal.userId },
      groupId,
      group.status,
      toStatus,
    );
    if (updated === null) {
      throw AppErrors.conflict("This vendor group's status already changed — reload and retry.");
    }

    // Audit Trail review (Phase 6): the master spec asks every vendor-group
    // status change to record orderId/vendor(actor)/warehouseId/previousStatus/
    // newStatus/timestamp. actorId + entityId + created_at (implicit) plus
    // this changes block together carry the full set.
    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "order_vendor_group.status_changed",
      entityType: "order_vendor_group",
      entityId: groupId,
      changes: {
        orderId: group.orderId,
        warehouseId,
        from: group.status,
        to: toStatus,
        override: false,
      },
    });
    await this.events.publish({
      type: "order_vendor_group.status_changed",
      companyId,
      actorId: eventActorId(principal),
      occurredAt: this.clock.now(),
      payload: {
        orderId: updated.orderId,
        orderVendorGroupId: groupId,
        warehouseId,
        fromStatus: group.status,
        toStatus,
        override: false,
      },
    });
    return updated;
  }

  /**
   * Set **any** vendor group in one of the company's orders to any status, in
   * either direction (Vendor Accounts). The counterpart to
   * {@link updateMyVendorGroupStatus}: a vendor can only move forward, so a
   * group wrongly marked `delivered` can only be walked back by someone above
   * them. Gated by `orders.vendor_groups.override`, which the catalog seeds
   * into the Owner and Manager templates only — a Store Manager's plain
   * `orders.manage` is deliberately not enough.
   *
   * `groupId` is verified to belong to `orderId` (and to the caller's tenant)
   * so a group id from another order can't be steered through this route; a
   * mismatch is the same `404` as one that never existed. A no-op target is a
   * `422` — the audit trail never carries an empty transition. A concurrent
   * change that moved the group off `fromStatus` first is a `409`.
   */
  async overrideVendorGroupStatus(
    principal: RequestPrincipal,
    orderId: string,
    groupId: string,
    toStatus: string,
  ): Promise<OrderVendorGroupView> {
    const companyId = this.requireTenant(principal);

    const group = await this.repo.findVendorGroupById(companyId, groupId);
    if (group === null || group.orderId !== orderId) {
      throw AppErrors.notFound("Vendor group not found.");
    }
    if (!isValidVendorGroupStatus(toStatus)) {
      throw AppErrors.validation("Request validation failed", [
        { field: "toStatus", messages: ["toStatus is not a recognized vendor group status."] },
      ]);
    }
    const from = group.status as VendorGroupStatus;
    if (!isValidVendorGroupStatus(from) || !canOverrideVendorGroupStatus(from, toStatus)) {
      throw this.mapError(new IllegalTransitionError(group.status, toStatus));
    }

    const updated = await this.repo.updateVendorGroupStatus(
      { companyId, actorId: principal.userId },
      groupId,
      group.status,
      toStatus,
    );
    if (updated === null) {
      throw AppErrors.conflict("This vendor group's status already changed — reload and retry.");
    }

    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "order_vendor_group.status_changed",
      entityType: "order_vendor_group",
      entityId: groupId,
      changes: {
        orderId: group.orderId,
        warehouseId: group.warehouseId,
        from: group.status,
        to: toStatus,
        // Distinguishes a manager's correction from the vendor's own progress:
        // without it a backward row is indistinguishable from a vendor bug.
        override: true,
      },
    });
    await this.events.publish({
      type: "order_vendor_group.status_changed",
      companyId,
      actorId: eventActorId(principal),
      occurredAt: this.clock.now(),
      payload: {
        orderId: updated.orderId,
        orderVendorGroupId: groupId,
        warehouseId: group.warehouseId,
        fromStatus: group.status,
        toStatus,
        override: true,
      },
    });
    return updated;
  }

  // ---- Moving a line to another vendor (2026-12-23) ------------------------

  /** Who fulfils each line of an order, and whether its lines may still move. */
  async listItemVendors(principal: RequestPrincipal, id: string): Promise<OrderItemVendorsView> {
    const companyId = this.requireTenant(principal);
    await this.getOne(principal, id);
    const view = await this.repo.listItemVendors(companyId, id);
    if (view === null) throw AppErrors.notFound("Order not found.");
    return view;
  }

  /**
   * What every `processing` order still needs, by vendor and product. Ignores
   * the page's filters on purpose, but not who may see which orders.
   */
  async listProcessingProducts(principal: RequestPrincipal): Promise<ProcessingProductsView> {
    const companyId = this.requireTenant(principal);
    const seesAll = await this.canSeeAllOrders(principal);
    return this.repo.listProcessingProducts(companyId, seesAll ? null : principal.userId);
  }

  /**
   * Give a vendor line's product its first wholesale price. `orders.manage` is
   * enough because it can only fill a gap: changing a price that exists stays
   * with `products.manage`. The price is the product's own, so every unpriced
   * order of it is settled at once. Allowed after shipping: that is when the
   * vendor's dues are counted.
   */
  async setItemWholesalePrice(
    principal: RequestPrincipal,
    id: string,
    orderItemId: string,
    unitCostMinor: number,
  ): Promise<WholesaleCostResult> {
    const companyId = this.requireTenant(principal);
    const order = await this.getOne(principal, id);
    const item = order.items.find((i) => i.id === orderItemId);
    if (item === undefined) throw AppErrors.notFound("Order item not found.");
    const vendors = await this.repo.listItemVendors(companyId, id);
    if (vendors?.items.find((i) => i.orderItemId === orderItemId)?.isVendor !== true) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "UNPROCESSABLE_ENTITY",
        "سعر الجملة لمنتجات التجار فقط.",
      );
    }
    return this.products.setMissingWholesaleCost(principal, item.variantId, unitCostMinor);
  }

  /** Where one line can go, and what its vendor is paid for it today. */
  async transferOptions(
    principal: RequestPrincipal,
    id: string,
    orderItemId: string,
  ): Promise<TransferOptionsView> {
    const companyId = this.requireTenant(principal);
    await this.getOne(principal, id);
    const view = await this.repo.transferOptions(companyId, id, orderItemId);
    if (view === null) throw AppErrors.notFound("Order item not found.");
    return view;
  }

  /**
   * Move one line to another vendor (or the company's own warehouse). Open to
   * anyone holding `orders.manage` who can see the order — the owner's call —
   * so the audit row carries both warehouses and both prices.
   */
  async transferItem(
    principal: RequestPrincipal,
    id: string,
    orderItemId: string,
    input: TransferItemInput,
  ): Promise<OrderItemVendorsView> {
    const companyId = this.requireTenant(principal);
    await this.getOne(principal, id);
    let moved;
    try {
      moved = await this.repo.transferItem(
        { companyId, actorId: principal.userId },
        id,
        orderItemId,
        input,
      );
    } catch (error) {
      throw this.mapError(error);
    }
    if (moved === null) throw AppErrors.notFound("Order item not found.");
    const { orderNumber, notifyVendors, ...changes } = moved;
    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "order.item_transferred",
      entityType: "order",
      entityId: id,
      changes: { orderItemId, ...changes },
    });
    await this.events.publish({
      type: "order_item.vendor_transferred",
      companyId,
      actorId: eventActorId(principal),
      occurredAt: this.clock.now(),
      payload: {
        orderId: id,
        orderNumber,
        orderItemId,
        fromWarehouseId: moved.fromWarehouseId,
        toWarehouseId: moved.toWarehouseId,
        notifyVendors,
      },
    });
    return this.listItemVendors(principal, id);
  }

  // ---- internals -----------------------------------------------------------

  /** Record the durable audit row + emit `order.status_changed` for a transition. */
  private async recordTransition(
    principal: RequestPrincipal,
    change: StatusChangeResult,
  ): Promise<void> {
    await this.audit.record({
      companyId: principal.companyId as string,
      actorId: principal.userId,
      action: "order.status_changed",
      entityType: "order",
      entityId: change.order.id,
      changes: { from: change.fromStatus, to: change.toStatus },
    });
    await this.events.publish({
      type: "order.status_changed",
      companyId: principal.companyId as string,
      actorId: eventActorId(principal),
      occurredAt: this.clock.now(),
      payload: {
        orderId: change.order.id,
        fromStatus: change.fromStatus,
        toStatus: change.toStatus,
      },
    });
    // Completing an order collects whatever was still outstanding.
    await this.recordPaymentCollected(principal, change.order.id, change.collectedDelta);
  }

  /** Audit row + `payment.collected` event when an order's collected money went up. */
  private async recordPaymentCollected(
    principal: RequestPrincipal,
    orderId: string,
    amountMinor: number,
  ): Promise<void> {
    if (amountMinor <= 0) return;
    const companyId = principal.companyId as string;
    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "order.payment_collected",
      entityType: "order",
      entityId: orderId,
      changes: { amountMinor },
    });
    await this.events.publish({
      type: "payment.collected",
      companyId,
      actorId: eventActorId(principal),
      occurredAt: this.clock.now(),
      payload: { orderId, amountMinor },
    });
  }

  /** Resolve `applyStock` from the company's `inventory` feature (decision D2). */
  private async toTransitionInput(
    principal: RequestPrincipal,
    command: TransitionCommand,
  ): Promise<TransitionInput> {
    const caps = await this.access.resolve(principal);
    return {
      toStatus: command.toStatus,
      ...(command.reasonId !== undefined ? { reasonId: command.reasonId } : {}),
      ...(command.note !== undefined ? { note: command.note } : {}),
      applyStock: caps.features.includes(INVENTORY_FEATURE),
    };
  }

  private parseQuery(rawQuery: RawOrderListQuery): ParsedOrderListQuery {
    const { query, errors } = parseOrderListQuery(rawQuery);
    if (query === undefined) throw AppErrors.validation("Request validation failed", errors);
    return query;
  }

  /** Render an import row failure into a stable code/message pair (no throw). */
  private toImportError(error: unknown): { code: string; message: string } {
    const mapped = this.mapError(error);
    if (mapped instanceof AppException) {
      const payload = mapped.getResponse() as { code?: string; message?: string };
      return {
        code: payload.code ?? "UNPROCESSABLE_ENTITY",
        message: payload.message ?? "The order could not be created.",
      };
    }
    return { code: "INTERNAL", message: "The order could not be created." };
  }

  private requireTenant(principal: RequestPrincipal): string {
    if (principal.companyId === null) {
      throw AppErrors.forbidden("Select an active company first.");
    }
    return principal.companyId;
  }

  /**
   * Whether the caller sees every order in the company (Owner/Manager, or
   * anyone else explicitly granted `orders.assign`) rather than only orders
   * assigned to them.
   */
  private async canSeeAllOrders(principal: RequestPrincipal): Promise<boolean> {
    const caps = await this.access.resolve(principal);
    return can(caps, { permission: "orders.assign" });
  }

  /** Force a list/count query to the caller's own assigned orders unless they see all. */
  private async scopeToOwnOrders(
    principal: RequestPrincipal,
    query: ParsedOrderListQuery,
  ): Promise<ParsedOrderListQuery> {
    if (await this.canSeeAllOrders(principal)) return query;
    return { ...query, assigneeId: principal.userId };
  }

  /** 404 (never leak existence) when the caller can't see all orders and isn't the assignee. */
  private async assertVisible(
    principal: RequestPrincipal,
    order: { readonly assigneeId: string | null },
  ): Promise<void> {
    if (order.assigneeId === principal.userId) return;
    if (await this.canSeeAllOrders(principal)) return;
    throw AppErrors.notFound("Order not found.");
  }

  /** Split a bulk id list into ones the caller may act on and not-found results for the rest. */
  private async partitionByVisibility(
    principal: RequestPrincipal,
    companyId: string,
    ids: readonly string[],
  ): Promise<{ allowedIds: string[]; deniedResults: BulkItemResult[] }> {
    if (await this.canSeeAllOrders(principal)) return { allowedIds: [...ids], deniedResults: [] };

    const allowedIds: string[] = [];
    const deniedResults: BulkItemResult[] = [];
    for (const id of ids) {
      const order = await this.repo.findById(companyId, id);
      if (order !== null && order.assigneeId === principal.userId) {
        allowedIds.push(id);
      } else {
        deniedResults.push({
          orderId: id,
          ok: false,
          error: { code: "NOT_FOUND", message: "Order not found." },
        });
      }
    }
    return { allowedIds, deniedResults };
  }

  private mapError(error: unknown): unknown {
    if (error instanceof DuplicateOrderError) {
      return AppErrors.conflict(error.message, [{ field: error.field, messages: [error.message] }]);
    }
    if (error instanceof InsufficientStockError) {
      return new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "UNPROCESSABLE_ENTITY",
        error.message,
        [{ field: error.field, messages: [error.message], shortages: error.shortages }],
      );
    }
    if (
      error instanceof ReferenceNotFoundError ||
      error instanceof IllegalTransitionError ||
      error instanceof ReasonRequiredError ||
      error instanceof EmptyOrderError ||
      error instanceof InvalidAmountError ||
      error instanceof PaymentStatusMismatchError ||
      error instanceof OrderItemsLockedError ||
      error instanceof TransferNotAllowedError ||
      error instanceof SameVendorTransferError ||
      error instanceof TransferPriceRequiredError
    ) {
      const field = "field" in error && typeof error.field === "string" ? error.field : "status";
      return new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "UNPROCESSABLE_ENTITY",
        error.message,
        [{ field, messages: [error.message] }],
      );
    }
    if (error instanceof OrderNotTestError) {
      return new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "UNPROCESSABLE_ENTITY",
        error.message,
        [{ field: error.field, messages: [error.message] }],
      );
    }
    if (error instanceof OrderHasDependentsError) {
      return AppErrors.conflict(error.message, [
        { field: error.blocker, messages: [error.message] },
      ]);
    }
    if (error instanceof InvalidListCursorError) {
      return AppErrors.badRequest(error.message);
    }
    return error;
  }
}
