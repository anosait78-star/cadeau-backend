import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from "@nestjs/swagger";
import type { Response } from "express";
import { AccessGuard } from "../../../shared/access/access.guard";
import { RequireCapability } from "../../../shared/access/require-capability.decorator";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import { CurrentUser } from "../../../shared/auth/current-user.decorator";
import { JwtAuthGuard } from "../../../shared/auth/jwt-auth.guard";
import { OrdersService } from "../application/orders.service";
import type { RawOrderListQuery } from "../domain/list-query";
import {
  AssignOrderDto,
  BulkAssignDto,
  BulkResultDto,
  BulkStatusDto,
  CreateOrderDto,
  ImportOrdersDto,
  ImportResultDto,
  OrderActivityListDto,
  OrderDto,
  ItemWholesalePriceDto,
  OrderItemVendorsDto,
  ProcessingProductsDto,
  SetItemWholesalePriceDto,
  OrderListDto,
  OrderMonthlyNumbersDto,
  OrderStatusCountsDto,
  OrderVendorGroupDto,
  OrderVendorGroupListDto,
  ParseOrderDto,
  ParsedDraftDto,
  TransferOptionsDto,
  TransferOrderItemDto,
  TransitionOrderDto,
  UpdateOrderDto,
  UpdateVendorGroupStatusDto,
} from "./dto/orders.dto";

/** The feature key this module is gated under (access catalog). */
const ORDERS_FEATURE = "orders";

/** The idempotency header (api-conventions §Idempotency). */
const IDEMPOTENCY_HEADER = "Idempotency-Key";

/**
 * Order endpoints under `/v1/orders` (contract: docs/api/orders.md). Every route
 * requires a valid access token and the three-layer {@link AccessGuard}: reads
 * need `orders.read`, most writes need `orders.manage` (decision D1 — the
 * catalog defines only `read`/`manage`, so status/import fold into `manage`).
 * `assign`/`bulk/assign` are the one exception, gated by `orders.assign`
 * instead (EPIC-15): assigning is what makes an order visible to a member in
 * the first place, so it's reserved for Owner/Manager, never folded into the
 * broader `orders.manage`. `orders.assign` also controls list/detail
 * visibility — see `OrdersService.canSeeAllOrders`. The tenant comes from the
 * token, never the payload (ADR-003).
 *
 * `POST /v1/orders` honours `Idempotency-Key` (the EPIC-9/10 pattern): a retry
 * replays the original order (`200`, not `201`) and writes no audit row / event.
 */
@ApiTags("orders")
@Controller("orders")
@UseGuards(JwtAuthGuard, AccessGuard)
@ApiBearerAuth()
export class OrdersController {
  constructor(private readonly service: OrdersService) {}

  @Get()
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.read" })
  @ApiOperation({ summary: "List orders (keyset, filtered)", operationId: "listOrders" })
  @ApiOkResponse({ type: OrderListDto })
  async list(
    @CurrentUser() principal: RequestPrincipal,
    @Query() rawQuery: RawOrderListQuery,
  ): Promise<OrderListDto> {
    return OrderListDto.from(await this.service.list(principal, rawQuery));
  }

  @Get("status-counts")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.read" })
  @ApiOperation({
    summary: "Per-status counts for the status tabs",
    operationId: "orderStatusCounts",
  })
  @ApiOkResponse({ type: OrderStatusCountsDto })
  async statusCounts(
    @CurrentUser() principal: RequestPrincipal,
    @Query() rawQuery: RawOrderListQuery,
  ): Promise<OrderStatusCountsDto> {
    return OrderStatusCountsDto.from(await this.service.statusCounts(principal, rawQuery));
  }

  // Declared before any `:orderId` route on purpose: Nest matches in
  // declaration order, and `monthly-numbers` must never be read as an id.
  @Get("monthly-numbers")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.read" })
  @ApiOperation({
    summary: "Each order's number within its own month (orders board display only)",
    operationId: "orderMonthlyNumbers",
  })
  @ApiOkResponse({ type: OrderMonthlyNumbersDto })
  async monthlyNumbers(
    @CurrentUser() principal: RequestPrincipal,
    @Query("ids") ids: string | undefined,
  ): Promise<OrderMonthlyNumbersDto> {
    return OrderMonthlyNumbersDto.from(await this.service.monthlyNumbers(principal, ids));
  }

  // Before any `:orderId` route, like `monthly-numbers`.
  @Get("processing-products")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.read" })
  @ApiOperation({
    summary: "Every product the processing orders need, by vendor",
    operationId: "listProcessingProducts",
  })
  @ApiOkResponse({ type: ProcessingProductsDto })
  async processingProducts(
    @CurrentUser() principal: RequestPrincipal,
  ): Promise<ProcessingProductsDto> {
    return ProcessingProductsDto.from(await this.service.listProcessingProducts(principal));
  }

  @Post()
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({ summary: "Create an order", operationId: "createOrder" })
  @ApiHeader({ name: IDEMPOTENCY_HEADER, required: false })
  @ApiCreatedResponse({ type: OrderDto })
  async create(
    @CurrentUser() principal: RequestPrincipal,
    @Body() body: CreateOrderDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OrderDto> {
    const { order, replayed } = await this.service.create(principal, {
      ...body,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    res.status(replayed ? HttpStatus.OK : HttpStatus.CREATED);
    res.setHeader("Location", `/v1/orders/${order.id}`);
    return OrderDto.fromDetail(await this.service.withCreator(principal, order));
  }

  @Post("bulk/status")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({
    summary: "Bulk status change (per-item results)",
    operationId: "bulkOrderStatus",
  })
  @ApiHeader({ name: IDEMPOTENCY_HEADER, required: false })
  @ApiOkResponse({ type: BulkResultDto })
  async bulkStatus(
    @CurrentUser() principal: RequestPrincipal,
    @Body() body: BulkStatusDto,
  ): Promise<BulkResultDto> {
    return BulkResultDto.from(
      await this.service.bulkTransition(principal, body.orderIds, {
        toStatus: body.toStatus,
        ...(body.reasonId !== undefined ? { reasonId: body.reasonId } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
      }),
    );
  }

  @Post("bulk/assign")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.assign" })
  @ApiOperation({ summary: "Bulk assignment (per-item results)", operationId: "bulkOrderAssign" })
  @ApiHeader({ name: IDEMPOTENCY_HEADER, required: false })
  @ApiOkResponse({ type: BulkResultDto })
  async bulkAssign(
    @CurrentUser() principal: RequestPrincipal,
    @Body() body: BulkAssignDto,
  ): Promise<BulkResultDto> {
    return BulkResultDto.from(
      await this.service.bulkAssign(principal, body.orderIds, body.assigneeId),
    );
  }

  @Post("parse")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({
    summary: "Deterministic smart-paste → draft fields (no AI)",
    description:
      "Parses pasted text into name/phone/address/items using Regex + heuristics " +
      "only. 100% deterministic (ADR-0004); never calls an AI service.",
    operationId: "parseOrder",
  })
  @ApiOkResponse({ type: ParsedDraftDto })
  parse(@CurrentUser() principal: RequestPrincipal, @Body() body: ParseOrderDto): ParsedDraftDto {
    return ParsedDraftDto.from(this.service.parse(principal, body.text));
  }

  @Post("import")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({
    summary: "Import orders from CSV with a column mapping",
    description: "Each data row becomes one order; the response reports a per-row result.",
    operationId: "importOrders",
  })
  @ApiOkResponse({ type: ImportResultDto })
  async importOrders(
    @CurrentUser() principal: RequestPrincipal,
    @Body() body: ImportOrdersDto,
  ): Promise<ImportResultDto> {
    const { results } = await this.service.importOrders(principal, body.csv, body.mapping);
    return ImportResultDto.from(results);
  }

  @Get(":orderId")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.read" })
  @ApiOperation({ summary: "Order detail (items + money)", operationId: "getOrder" })
  @ApiOkResponse({ type: OrderDto })
  async getOne(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
  ): Promise<OrderDto> {
    return OrderDto.fromDetail(await this.service.getOne(principal, orderId));
  }

  @Patch(":orderId")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({ summary: "Edit order fields", operationId: "updateOrder" })
  @ApiOkResponse({ type: OrderDto })
  async update(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
    @Body() body: UpdateOrderDto,
  ): Promise<OrderDto> {
    const order = await this.service.update(principal, orderId, body);
    return OrderDto.fromDetail(await this.service.withCreator(principal, order));
  }

  @Post(":orderId/status")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({ summary: "Transition order status", operationId: "transitionOrder" })
  @ApiOkResponse({ type: OrderDto })
  async transition(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
    @Body() body: TransitionOrderDto,
  ): Promise<OrderDto> {
    const order = await this.service.transition(principal, orderId, {
      toStatus: body.toStatus,
      ...(body.reasonId !== undefined ? { reasonId: body.reasonId } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    return OrderDto.fromDetail(await this.service.withCreator(principal, order));
  }

  @Delete(":orderId")
  @HttpCode(HttpStatus.NO_CONTENT)
  // Irreversible, so its own permission — not `orders.manage` (2026-12-02).
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.delete_test" })
  @ApiOperation({
    summary: "Permanently delete an order marked as a test",
    description:
      "422 unless the order's status is `test`; 409 while a shipment, invoice, refund or vendor-ledger line still points at it.",
    operationId: "deleteTestOrder",
  })
  @ApiNoContentResponse({ description: "Deleted." })
  async deleteTest(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
  ): Promise<void> {
    await this.service.deleteTestOrder(principal, orderId);
  }

  @Post(":orderId/assign")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.assign" })
  @ApiOperation({ summary: "Assign an order to a member", operationId: "assignOrder" })
  @ApiOkResponse({ type: OrderDto })
  async assign(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
    @Body() body: AssignOrderDto,
  ): Promise<OrderDto> {
    const order = await this.service.assign(principal, orderId, body.assigneeId);
    return OrderDto.fromDetail(await this.service.withCreator(principal, order));
  }

  @Get(":orderId/vendor-groups")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.read" })
  @ApiOperation({
    summary: "Order vendor groups — items grouped by warehouse (Vendor Accounts, Phase 2)",
    operationId: "listOrderVendorGroups",
  })
  @ApiOkResponse({ type: OrderVendorGroupListDto })
  async vendorGroups(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
  ): Promise<OrderVendorGroupListDto> {
    return OrderVendorGroupListDto.from(await this.service.listVendorGroups(principal, orderId));
  }

  @Post(":orderId/vendor-groups/:groupId/status")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.vendor_groups.override" })
  @ApiOperation({
    summary: "Set a vendor group's status, in either direction (Vendor Accounts)",
    description:
      "Manager-level correction of a vendor's own group — the vendor's own route only moves forward.",
    operationId: "overrideOrderVendorGroupStatus",
  })
  @ApiOkResponse({ type: OrderVendorGroupDto })
  async overrideVendorGroupStatus(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
    @Param("groupId", ParseUUIDPipe) groupId: string,
    @Body() body: UpdateVendorGroupStatusDto,
  ): Promise<OrderVendorGroupDto> {
    return OrderVendorGroupDto.from(
      await this.service.overrideVendorGroupStatus(principal, orderId, groupId, body.toStatus),
    );
  }

  @Get(":orderId/item-vendors")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.read" })
  @ApiOperation({
    summary: "Who fulfils each line of an order",
    operationId: "listOrderItemVendors",
  })
  @ApiOkResponse({ type: OrderItemVendorsDto })
  async itemVendors(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
  ): Promise<OrderItemVendorsDto> {
    return OrderItemVendorsDto.from(await this.service.listItemVendors(principal, orderId));
  }

  @Get(":orderId/items/:itemId/transfer-options")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({
    summary: "Where an order line can be moved to",
    operationId: "getOrderItemTransferOptions",
  })
  @ApiOkResponse({ type: TransferOptionsDto })
  async transferOptions(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
    @Param("itemId", ParseUUIDPipe) itemId: string,
  ): Promise<TransferOptionsDto> {
    return TransferOptionsDto.from(await this.service.transferOptions(principal, orderId, itemId));
  }

  @Post(":orderId/items/:itemId/transfer")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({
    summary: "Move an order line to another vendor",
    description:
      "Until the order ships. The new vendor need not stock the product; the order's own prices and total never change.",
    operationId: "transferOrderItem",
  })
  @ApiOkResponse({ type: OrderItemVendorsDto })
  async transferItem(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
    @Param("itemId", ParseUUIDPipe) itemId: string,
    @Body() body: TransferOrderItemDto,
  ): Promise<OrderItemVendorsDto> {
    return OrderItemVendorsDto.from(
      await this.service.transferItem(principal, orderId, itemId, body),
    );
  }

  @Post(":orderId/items/:itemId/wholesale-price")
  @HttpCode(HttpStatus.OK)
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.manage" })
  @ApiOperation({
    summary: "Give a vendor line's product its first wholesale price",
    description:
      "Set on the product itself, so it settles every unpriced order of it. A price that already exists is left as it was (`applied: false`).",
    operationId: "setOrderItemWholesalePrice",
  })
  @ApiOkResponse({ type: ItemWholesalePriceDto })
  async setItemWholesalePrice(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
    @Param("itemId", ParseUUIDPipe) itemId: string,
    @Body() body: SetItemWholesalePriceDto,
  ): Promise<ItemWholesalePriceDto> {
    return ItemWholesalePriceDto.from(
      await this.service.setItemWholesalePrice(principal, orderId, itemId, body.unitCostMinor),
    );
  }

  @Get(":orderId/activity")
  @RequireCapability({ feature: ORDERS_FEATURE, permission: "orders.read" })
  @ApiOperation({ summary: "Order activity log (keyset)", operationId: "listOrderActivity" })
  @ApiOkResponse({ type: OrderActivityListDto })
  async activity(
    @CurrentUser() principal: RequestPrincipal,
    @Param("orderId", ParseUUIDPipe) orderId: string,
    @Query("limit") limit: string | undefined,
    @Query("cursor") cursor: string | undefined,
  ): Promise<OrderActivityListDto> {
    return OrderActivityListDto.from(
      await this.service.listActivity(principal, orderId, limit, cursor),
    );
  }
}
