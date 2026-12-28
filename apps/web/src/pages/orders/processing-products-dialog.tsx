import { Download, Package, Printer } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { Translate } from "@/components/i18n/translate-type";
import { OrderItemOptions } from "@/components/order-item-options/order-item-options";
import { ErrorState } from "@/components/states/error-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { Spinner } from "@/components/ui/spinner";
import { ZoomableImage } from "@/components/zoomable-image/zoomable-image";
import {
  listProcessingProducts,
  type ProcessingProduct,
  type ProcessingProducts,
} from "@/features/orders/orders-api";
import { downloadCsv } from "./orders-export";
import {
  groupByVendor,
  printHtml,
  processingProductsToCsv,
  processingProductsToHtml,
  type ProcessingProductsLabels,
} from "./processing-products-output";

/** Every product the `processing` orders need, by vendor, to prepare from. */
export function ProcessingProductsDialog({
  locale,
  t,
  onClose,
  onOpenOrder,
}: {
  readonly locale: string;
  readonly t: Translate;
  readonly onClose: () => void;
  readonly onOpenOrder: (orderId: string) => void;
}): ReactNode {
  const [data, setData] = useState<ProcessingProducts | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");

  const load = useCallback(async (): Promise<void> => {
    setFailed(false);
    try {
      setData(await listProcessingProducts());
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const words = query.trim().toLowerCase().split(/\s+/);
  const shown = (data?.products ?? []).filter((p) => {
    const text = `${p.name} ${p.warehouseName ?? t("orders.transfer.noVendor")}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const labels: ProcessingProductsLabels = {
    title: t("orders.allProducts.title"),
    vendor: t("orders.allProducts.vendor"),
    noVendor: t("orders.transfer.noVendor"),
    product: t("orders.allProducts.product"),
    quantity: t("orders.allProducts.quantity"),
    order: t("orders.allProducts.order"),
    details: t("orders.allProducts.details"),
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={labels.title}
      closeLabel={t("orders.allProducts.close")}
      {...(data === null
        ? {}
        : {
            description: t("orders.allProducts.summary", {
              products: data.products.length,
              units: data.unitCount,
              orders: data.orderCount,
            }),
          })}
    >
      {failed ? (
        <div className="p-6">
          <ErrorState onRetry={() => void load()} />
        </div>
      ) : data === null ? (
        <div role="status" className="flex flex-1 items-center justify-center p-6">
          <Spinner />
        </div>
      ) : data.products.length === 0 ? (
        <p className="p-6 text-center text-sm text-muted-foreground">
          {t("orders.allProducts.empty")}
        </p>
      ) : (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border p-4">
            <Input
              type="search"
              className="min-w-0 flex-1 basis-52"
              aria-label={t("orders.allProducts.search")}
              placeholder={t("orders.allProducts.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <Button
              variant="outline"
              disabled={shown.length === 0}
              onClick={() =>
                printHtml(
                  processingProductsToHtml(shown, labels, locale.startsWith("ar") ? "rtl" : "ltr"),
                )
              }
            >
              <Printer aria-hidden className="h-4 w-4" />
              {t("orders.actions.print")}
            </Button>
            <Button
              variant="outline"
              disabled={shown.length === 0}
              onClick={() =>
                downloadCsv(processingProductsToCsv(shown, labels), "processing-products.csv")
              }
            >
              <Download aria-hidden className="h-4 w-4" />
              {t("orders.allProducts.download")}
            </Button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4 text-sm">
            {shown.length === 0 ? (
              <p className="py-6 text-center text-muted-foreground">
                {t("orders.allProducts.noMatch")}
              </p>
            ) : null}
            {groupByVendor(shown).map((group) => (
              <section key={group.key} className="flex flex-col gap-2">
                <h3 className="flex items-center justify-between gap-2 font-semibold">
                  <span className="min-w-0 break-words">{group.name ?? labels.noVendor}</span>
                  <span className="shrink-0 text-xs font-normal text-muted-foreground">
                    {t("orders.allProducts.units", {
                      count: group.products.reduce((sum, p) => sum + p.quantity, 0),
                    })}
                  </span>
                </h3>
                <ul className="flex flex-col divide-y divide-border rounded-xl border border-border">
                  {group.products.map((product) => (
                    <ProductRow
                      key={product.variantId}
                      product={product}
                      t={t}
                      onOpenOrder={onOpenOrder}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

function ProductRow({
  product,
  t,
  onOpenOrder,
}: {
  readonly product: ProcessingProduct;
  readonly t: Translate;
  readonly onOpenOrder: (orderId: string) => void;
}): ReactNode {
  return (
    <li className="flex gap-3 p-3">
      {product.imageUrl === null ? (
        <span
          aria-hidden
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
        >
          <Package className="h-5 w-5" />
        </span>
      ) : (
        <ZoomableImage src={product.imageUrl} name={product.name} t={t} className="h-12 w-12" />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-start justify-between gap-3">
          <span className="min-w-0 break-words font-medium">{product.name}</span>
          <span dir="ltr" className="shrink-0 text-base font-bold tabular-nums">
            × {product.quantity}
          </span>
        </div>
        <ul className="flex flex-wrap gap-2">
          {product.orders.map((order, index) => (
            <li
              // One order can hold the same product on two lines.
              key={`${order.orderId}-${index}`}
              className={order.options.length > 0 ? "flex w-full flex-col gap-1.5" : undefined}
            >
              <Button
                size="sm"
                variant="outline"
                className="min-h-11 self-start sm:min-h-0"
                aria-label={t("orders.allProducts.openOrder", { number: order.orderNumber })}
                onClick={() => onOpenOrder(order.orderId)}
              >
                <span dir="ltr" className="tabular-nums">
                  #{order.orderNumber} × {order.quantity}
                </span>
              </Button>
              <OrderItemOptions options={order.options} />
            </li>
          ))}
        </ul>
      </div>
    </li>
  );
}
