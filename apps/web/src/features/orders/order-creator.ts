import type { TranslationKey } from "@/i18n/dictionaries";
import type { OrderCreator, OrderSource } from "./orders-api";

/**
 * What to show as "entered by" for an order — or `null` to show nothing.
 * The API only sends `createdBy` to callers holding `orders.view_creator`, so
 * its absence (not `null`) means "this user may not see it": hide the row.
 */
export function orderCreatorLabel(
  order: { readonly source?: OrderSource; readonly createdBy?: OrderCreator | null },
  t: (key: TranslationKey) => string,
): string | null {
  if (order.createdBy === undefined) return null;
  if (order.source === "storefront") return t("orders.creator.storefront");
  if (order.createdBy === null) return t("orders.creator.unknown");
  return order.createdBy.name ?? t("orders.creator.formerMember");
}
