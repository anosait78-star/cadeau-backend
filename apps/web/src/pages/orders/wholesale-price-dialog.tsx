import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Translate } from "@/components/i18n/translate-type";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { BottomSheet } from "@/components/ui/sheet";
import {
  setOrderItemWholesalePrice,
  type ItemWholesalePrice,
  type OrderItem,
} from "@/features/orders/orders-api";
import { ApiError } from "@/lib/api-client";
import { formatMoney } from "@/lib/format-money";

/**
 * Gives a vendor's product its first wholesale price, from the order that
 * showed it was missing. It is the product's own price, and the dialog says so:
 * the transfer dialog beside it sets one for a single order.
 */
export function WholesalePriceDialog({
  orderId,
  item,
  vendorName,
  isDesktop,
  locale,
  t,
  onClose,
  onDone,
}: {
  readonly orderId: string;
  readonly item: OrderItem;
  readonly vendorName: string;
  readonly isDesktop: boolean;
  readonly locale: string;
  readonly t: Translate;
  readonly onClose: () => void;
  readonly onDone: (result: ItemWholesalePrice) => void;
}): ReactNode {
  const [price, setPrice] = useState("");
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  // Not `autoFocus`: the order panel behind still traps focus while this
  // mounts, and hands it to the close button, where Enter would dismiss.
  useEffect(() => {
    const timer = setTimeout(() => formRef.current?.querySelector("input")?.focus(), 0);
    return () => clearTimeout(timer);
  }, []);
  const [error, setError] = useState<string | null>(null);
  const minor = Math.round(Number(price) * 100);
  const valid = price.trim() !== "" && Number.isSafeInteger(minor) && minor > 0;

  const save = async (): Promise<void> => {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      onDone(await setOrderItemWholesalePrice(orderId, item.id, minor));
    } catch (failure) {
      setError(
        failure instanceof ApiError && failure.statusCode === 422
          ? failure.message
          : t("orders.wholesale.failed"),
      );
      setSaving(false);
    }
  };

  const touch = isDesktop ? undefined : "min-h-11";
  const body = (
    <form
      ref={formRef}
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-sm sm:p-6"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p>
        <span className="font-medium">{item.nameSnapshot}</span>
        <span className="block text-muted-foreground">{vendorName}</span>
        <span className="block text-muted-foreground">
          {t("orders.wholesale.sellPrice", { price: formatMoney(item.price, locale) })}
        </span>
      </p>
      <label className="flex flex-col gap-1.5">
        <span>{t("orders.wholesale.price")}</span>
        <Input
          type="number"
          min="0.01"
          step="0.01"
          inputMode="decimal"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
        />
        <span className="text-xs text-muted-foreground">{t("orders.wholesale.hint")}</span>
      </label>
      {valid && minor > item.price ? (
        <p role="alert" className="rounded-lg bg-warning/10 p-3 text-warning">
          {t("orders.transfer.overPrice")}
        </p>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className={isDesktop ? "flex justify-end gap-2" : "flex flex-col gap-2"}>
        <Button type="submit" className={touch} disabled={!valid || saving}>
          {t("orders.wholesale.save")}
        </Button>
        <Button
          type="button"
          variant="outline"
          className={touch}
          disabled={saving}
          onClick={onClose}
        >
          {t("orders.transfer.cancel")}
        </Button>
      </div>
    </form>
  );
  const shared = {
    open: true,
    title: t("orders.wholesale.action"),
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
