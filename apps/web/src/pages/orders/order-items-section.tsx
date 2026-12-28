import { OrderItemOptions } from "@/components/order-item-options/order-item-options";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowLeftRight, Package, Store, Tag } from "lucide-react";
import { PermissionGate } from "@/components/access/permission-gate";
import { StatusBadge } from "@/components/status-badge/status-badge";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { BottomSheet } from "@/components/ui/sheet";
import {
  getTransferOptions,
  listOrderItemVendors,
  transferOrderItem,
  type OrderDetail,
  type OrderItem,
  type OrderItemVendor,
  type OrderItemVendors,
  type TransferOptions,
} from "@/features/orders/orders-api";
import type { VendorGroupStatus } from "@/features/vendor/vendor-api";
import { VENDOR_GROUP_STATUS_TONE } from "@/features/vendor/vendor-group-status-tones";
import { ZoomableImage } from "@/components/zoomable-image/zoomable-image";
import { useIsDesktop } from "@/hooks/use-media-query";
import type { TranslationKey } from "@/i18n/dictionaries";
import { ApiError } from "@/lib/api-client";
import { formatMoney } from "@/lib/format-money";
import { WholesalePriceDialog } from "./wholesale-price-dialog";

type Translate = (key: TranslationKey, vars?: Record<string, string | number>) => string;

/** A typed EGP amount in piastres; null when empty, negative or not a number. */
function toMinor(value: string): number | null {
  const minor = Math.round(Number(value) * 100);
  return value.trim().length > 0 && Number.isFinite(minor) && minor >= 0 ? minor : null;
}

/**
 * The order's products, each with the vendor fulfilling it and — for staff
 * holding `orders.manage`, until the order ships — a way to move it to another
 * vendor. Who fulfils what loads separately, so the products themselves always
 * show even if that read fails.
 */
export function OrderItemsSection({
  detail,
  locale,
  t,
  onNotify,
  onTransferred,
  renderBadge,
}: {
  detail: OrderDetail;
  locale: string;
  t: Translate;
  onNotify: (text: string) => void;
  /** The order's activity and vendor tracking changed with the transfer. */
  onTransferred?: (() => void) | undefined;
  renderBadge: (item: OrderItem) => ReactNode;
}): ReactNode {
  const isDesktop = useIsDesktop();
  const [vendors, setVendors] = useState<OrderItemVendors | null>(null);
  const [failed, setFailed] = useState(false);
  const [moving, setMoving] = useState<OrderItem | null>(null);
  const [pricing, setPricing] = useState<OrderItem | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setFailed(false);
    try {
      setVendors(await listOrderItemVendors(detail.id));
    } catch {
      setFailed(true);
    }
  }, [detail.id]);

  // The status decides whether a transfer is still possible.
  useEffect(() => {
    void load();
  }, [load, detail.status]);

  const vendorOf = (item: OrderItem): OrderItemVendor | undefined =>
    vendors?.data.find((v) => v.orderItemId === item.id);

  const transferButton = (item: OrderItem): ReactNode =>
    vendors?.transferable === true ? (
      <PermissionGate permission="orders.manage">
        <Button
          size="sm"
          variant="outline"
          className={isDesktop ? "shrink-0" : "min-h-11 w-full"}
          aria-label={`${t("orders.transfer.action")}: ${item.nameSnapshot}`}
          onClick={() => setMoving(item)}
        >
          <ArrowLeftRight aria-hidden className="h-4 w-4" />
          {t("orders.transfer.action")}
        </Button>
      </PermissionGate>
    ) : null;

  return (
    <div className="flex flex-col gap-3 text-sm">
      {failed ? (
        <div role="alert" className="flex items-center justify-between gap-2 text-destructive">
          <span>{t("orders.transfer.vendorsFailed")}</span>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            {t("orders.transfer.retry")}
          </Button>
        </div>
      ) : null}
      {vendors !== null && !vendors.transferable ? (
        <p className="text-xs text-muted-foreground">{t("orders.transfer.locked")}</p>
      ) : null}
      <ul className="flex flex-col divide-y divide-border/70">
        {detail.items.map((item) => {
          const vendor = vendorOf(item);
          return (
            <li key={item.id} className="flex flex-col gap-2.5 py-3">
              <div className="flex items-center gap-3">
                <ItemThumb imageUrl={vendor?.imageUrl ?? null} name={item.nameSnapshot} t={t} />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="line-clamp-2 break-words font-medium leading-tight">
                      {item.nameSnapshot}
                    </span>
                    {renderBadge(item)}
                  </span>
                  {/* On its own line, so a long name can never push it out of sight. */}
                  <span dir="ltr" className="self-start text-xs tabular-nums text-muted-foreground">
                    {item.quantity} × {formatMoney(item.price, locale)}
                  </span>
                </div>
                <span dir="ltr" className="shrink-0 font-semibold tabular-nums">
                  {formatMoney(item.price * item.quantity, locale)}
                </span>
              </div>
              <OrderItemOptions options={item.options} />
              {vendor === undefined ? null : (
                <div
                  className={
                    isDesktop
                      ? "flex items-center justify-between gap-3 ps-[3.25rem]"
                      : "flex flex-col gap-2.5 rounded-xl bg-muted/40 p-3"
                  }
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Store aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate">
                      {vendor.warehouseName ?? t("orders.transfer.noVendor")}
                    </span>
                    {vendor.warehouseName !== null && !vendor.isVendor ? (
                      <StatusBadge tone="neutral" label={t("orders.transfer.ownWarehouse")} />
                    ) : null}
                    {vendor.isVendor && vendor.vendorStatus !== null ? (
                      <StatusBadge
                        tone={
                          VENDOR_GROUP_STATUS_TONE[vendor.vendorStatus as VendorGroupStatus] ??
                          "neutral"
                        }
                        label={t(`vendor.group.status.${vendor.vendorStatus}` as TranslationKey)}
                      />
                    ) : null}
                  </div>
                  {transferButton(item)}
                </div>
              )}
              {vendor?.needsWholesalePrice === true ? (
                <div
                  className={
                    isDesktop
                      ? "flex items-center justify-between gap-3 ps-[3.25rem]"
                      : "flex flex-col gap-2.5 rounded-xl bg-warning/10 p-3"
                  }
                >
                  <StatusBadge tone="warning" label={t("orders.wholesale.missing")} />
                  <PermissionGate permission="orders.manage">
                    <Button
                      size="sm"
                      variant="outline"
                      className={isDesktop ? "shrink-0" : "min-h-11 w-full"}
                      aria-label={`${t("orders.wholesale.action")}: ${item.nameSnapshot}`}
                      onClick={() => setPricing(item)}
                    >
                      <Tag aria-hidden className="h-4 w-4" />
                      {t("orders.wholesale.action")}
                    </Button>
                  </PermissionGate>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {pricing === null ? null : (
        <WholesalePriceDialog
          orderId={detail.id}
          item={pricing}
          vendorName={vendorOf(pricing)?.warehouseName ?? t("orders.transfer.noVendor")}
          isDesktop={isDesktop}
          locale={locale}
          t={t}
          onClose={() => setPricing(null)}
          onDone={(result) => {
            setPricing(null);
            onNotify(
              result.applied
                ? t("orders.wholesale.done")
                : t("orders.wholesale.already", {
                    price: formatMoney(result.wholesaleCostMinor, locale),
                  }),
            );
            // The same product may be on another line of this order.
            void load();
          }}
        />
      )}
      {moving === null ? null : (
        <TransferDialog
          orderId={detail.id}
          item={moving}
          fromName={vendorOf(moving)?.warehouseName ?? t("orders.transfer.noVendor")}
          isDesktop={isDesktop}
          t={t}
          onClose={() => setMoving(null)}
          onDone={(updated) => {
            setVendors(updated);
            setMoving(null);
            onNotify(t("orders.transfer.done"));
            onTransferred?.();
          }}
        />
      )}
    </div>
  );
}

function ItemThumb({
  imageUrl,
  name,
  t,
}: {
  imageUrl: string | null;
  name: string;
  t: Translate;
}): ReactNode {
  if (imageUrl !== null) {
    return <ZoomableImage src={imageUrl} name={name} t={t} className="h-10 w-10" />;
  }
  return (
    <span
      aria-hidden
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
    >
      <Package className="h-4 w-4" />
    </span>
  );
}

/** Pick the new vendor and what they are paid. A sheet on a phone, a dialog on a desktop. */
function TransferDialog({
  orderId,
  item,
  fromName,
  isDesktop,
  t,
  onClose,
  onDone,
}: {
  orderId: string;
  item: OrderItem;
  fromName: string;
  isDesktop: boolean;
  t: Translate;
  onClose: () => void;
  onDone: (vendors: OrderItemVendors) => void;
}): ReactNode {
  const [options, setOptions] = useState<TransferOptions | null>(null);
  const [target, setTarget] = useState("");
  const [price, setPrice] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const loaded = await getTransferOptions(orderId, item.id);
      setOptions(loaded);
      if (loaded.currentUnitCostMinor !== null) {
        setPrice(String(loaded.currentUnitCostMinor / 100));
      }
    } catch {
      setError(t("orders.transfer.optionsFailed"));
    }
    // `t` changes identity with the language only; reloading then would wipe
    // what was typed.
  }, [orderId, item.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const chosen = options?.targets.find((w) => w.warehouseId === target);
  const priceMinor = toMinor(price);
  const needsPrice = chosen?.isVendor === true;
  const canSave = chosen !== undefined && !saving && (!needsPrice || priceMinor !== null);

  const save = async (): Promise<void> => {
    if (chosen === undefined) return;
    setSaving(true);
    setError(null);
    try {
      onDone(
        await transferOrderItem(orderId, item.id, {
          toWarehouseId: chosen.warehouseId,
          unitCostMinor: needsPrice ? priceMinor : null,
          reason: reason.trim() === "" ? null : reason.trim(),
        }),
      );
    } catch (failure) {
      // A 422 says exactly what is wrong, in Arabic; anything else is generic.
      setError(
        failure instanceof ApiError && failure.statusCode === 422
          ? failure.message
          : t("orders.transfer.failed"),
      );
      setSaving(false);
    }
  };

  const body = (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-sm sm:p-6">
      <p>
        <span className="font-medium">
          {item.nameSnapshot} × {item.quantity}
        </span>
        <span className="block text-muted-foreground">
          {t("orders.transfer.from", { name: fromName })}
        </span>
      </p>
      {options === null && error === null ? (
        <p role="status" className="text-muted-foreground">
          {t("combobox.loading")}
        </p>
      ) : null}
      {options === null ? null : (
        <>
          <div className="flex flex-col gap-1.5">
            <span>{t("orders.transfer.to")}</span>
            <Combobox
              ariaLabel={t("orders.transfer.to")}
              value={target}
              onChange={setTarget}
              placeholder={t("orders.transfer.pick")}
              options={options.targets.map((w) => ({
                value: w.warehouseId,
                label: w.name,
                ...(w.isVendor ? {} : { hint: t("orders.transfer.ownWarehouse") }),
              }))}
            />
          </div>
          {needsPrice ? (
            <label className="flex flex-col gap-1.5">
              <span>{t("orders.transfer.price")}</span>
              <Input
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
              />
              <span className="text-xs text-muted-foreground">
                {t("orders.transfer.priceHint")}
              </span>
            </label>
          ) : null}
          {needsPrice && priceMinor !== null && priceMinor > item.price ? (
            <p role="alert" className="rounded-lg bg-warning/10 p-3 text-warning">
              {t("orders.transfer.overPrice")}
            </p>
          ) : null}
          {needsPrice && !chosen.hasAccount ? (
            <p className="rounded-lg bg-muted p-3 text-muted-foreground">
              {t("orders.transfer.noAccount")}
            </p>
          ) : null}
          <label className="flex flex-col gap-1.5">
            <span>{t("orders.transfer.reason")}</span>
            <Input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        </>
      )}
      {error === null ? null : (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className={isDesktop ? "flex justify-end gap-2" : "flex flex-col gap-2"}>
        {options === null && error !== null ? (
          <Button onClick={() => void load()}>{t("orders.transfer.retry")}</Button>
        ) : (
          <Button
            className={isDesktop ? undefined : "min-h-11"}
            disabled={!canSave}
            onClick={() => void save()}
          >
            {t("orders.transfer.confirm")}
          </Button>
        )}
        <Button
          variant="outline"
          className={isDesktop ? undefined : "min-h-11"}
          disabled={saving}
          onClick={onClose}
        >
          {t("orders.transfer.cancel")}
        </Button>
      </div>
    </div>
  );

  const shared = {
    open: true,
    title: t("orders.transfer.title"),
    onOpenChange: (open: boolean): void => {
      if (!open && !saving) onClose();
    },
  };
  return isDesktop ? (
    <Modal {...shared} size="sm" closeLabel={t("orders.transfer.cancel")}>
      {body}
    </Modal>
  ) : (
    <BottomSheet {...shared}>{body}</BottomSheet>
  );
}
