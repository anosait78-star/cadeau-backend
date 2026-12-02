import { Trash2 } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { PermissionGate } from "@/components/access/permission-gate";
import { ConfirmDialog } from "@/components/confirm-dialog/confirm-dialog";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/i18n-provider";
import { ApiError } from "@/lib/api-client";
import { deleteTestOrder } from "./orders-api";

/**
 * "Delete permanently" for an order marked as a test (2026-12-02). Rendered
 * only for a `test` order and only to holders of `orders.delete_test`; the
 * API re-checks both. Always confirms first — the delete cannot be undone —
 * and shows the server's reason when it refuses (a shipment, invoice, refund
 * or vendor-ledger line still pointing at the order).
 */
export function DeleteTestOrderButton({
  order,
  onDeleted,
}: {
  readonly order: { readonly id: string; readonly orderNumber: number; readonly status: string };
  readonly onDeleted: () => void;
}): ReactNode {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (order.status !== "test") return null;

  return (
    <PermissionGate permission="orders.delete_test">
      <div className="flex flex-col gap-1">
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5 self-start border-destructive/40 text-destructive hover:bg-destructive/10"
          onClick={() => {
            setError(null);
            setConfirming(true);
          }}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          {t("orders.deleteTest.button")}
        </Button>
        {error !== null ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {confirming ? (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setConfirming(false);
          }}
          title={t("orders.deleteTest.title", { number: order.orderNumber })}
          description={t("orders.deleteTest.description")}
          confirmLabel={t("orders.deleteTest.yes")}
          cancelLabel={t("orders.deleteTest.no")}
          destructive
          onConfirm={async () => {
            try {
              await deleteTestOrder(order.id);
              setConfirming(false);
              onDeleted();
            } catch (caught) {
              setConfirming(false);
              setError(caught instanceof ApiError ? caught.message : t("orders.deleteTest.failed"));
            }
          }}
        />
      ) : null}
    </PermissionGate>
  );
}
