import { ArrowLeft, ChevronDown, Package, Wallet } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link, useParams } from "react-router";
import { FeatureGate } from "@/components/access/feature-gate";
import { ProductThumb } from "@/components/product-thumb/product-thumb";
import { ErrorState } from "@/components/states/error-state";
import { LoadingState } from "@/components/states/loading-state";
import { Card, CardContent } from "@/components/ui/card";
import { useCapabilities } from "@/features/access/use-capabilities";
import { listWarehouses } from "@/features/inventory/inventory-api";
import { listWarehouseProducts, type WarehouseProduct } from "@/features/products/products-api";
import { getVendorBalance, type VendorBalance } from "@/features/vendor-payouts/vendor-payouts-api";
import { useI18n } from "@/i18n/i18n-provider";
import { cn } from "@/lib/cn";
import { formatMoney } from "@/lib/format-money";

/** Each block loads on its own: one failing (or forbidden) never blanks the others. */
type Load<T> = { kind: "loading" } | { kind: "error" } | { kind: "ready"; value: T };

/**
 * Loads once per `key` (here: the warehouse id) while `enabled`; `null` when
 * the caller may not see this block at all. `load` is read through a ref so
 * an inline arrow does not refetch on every render.
 */
function useLoad<T>(enabled: boolean, key: string, load: () => Promise<T>): Load<T> | null {
  const [state, setState] = useState<Load<T>>({ kind: "loading" });
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setState({ kind: "loading" });
    loadRef
      .current()
      .then((value) => {
        if (!cancelled) setState({ kind: "ready", value });
      })
      .catch(() => {
        if (!cancelled) setState({ kind: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, key]);
  return enabled ? state : null;
}

/**
 * One vendor at a glance (`/vendor-warehouses/:warehouseId`): how much we
 * bought from them — the wholesale value their vendor ledger has accrued, and
 * how much of it is paid — how many products they stock, and those products
 * behind a toggle. Purchases need `vendor_payouts.read`, products
 * `products.read`; a block the caller may not see is simply left out.
 */
export function VendorDetailPage(): ReactNode {
  return (
    <FeatureGate feature="inventory">
      <VendorDetailScreen />
    </FeatureGate>
  );
}

function VendorDetailScreen(): ReactNode {
  const { warehouseId = "" } = useParams<{ warehouseId: string }>();
  const { t } = useI18n();
  const name = useLoad(
    true,
    warehouseId,
    async () => (await listWarehouses()).find((w) => w.id === warehouseId)?.name ?? null,
  );

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 lg:p-6">
      <Link
        to="/vendor-warehouses"
        className="inline-flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden="true" />
        {t("vendorDetail.back")}
      </Link>

      <h1 className="text-2xl font-semibold">
        {name?.kind === "ready" ? (name.value ?? t("vendorDetail.unknown")) : "…"}
      </h1>

      <VendorOverview warehouseId={warehouseId} />

      {name?.kind === "error" ? <ErrorState /> : null}
    </div>
  );
}

/**
 * A vendor's figures: what we bought from them (paid / pending / owed), how
 * many products they stock, and the products behind a toggle. Shared by the
 * vendor page and the panel that opens when a vendor is tapped in the list.
 * Purchases need `vendor_payouts.read`, products `products.read`; a block the
 * caller may not see is simply left out.
 */
export function VendorOverview({ warehouseId }: { readonly warehouseId: string }): ReactNode {
  const { t, locale } = useI18n();
  const { has } = useCapabilities();
  const canSeePurchases = has({ feature: "vendor_payouts", permission: "vendor_payouts.read" });
  const canSeeProducts = has({ feature: "products", permission: "products.read" });
  const [showProducts, setShowProducts] = useState(false);

  const balance = useLoad<VendorBalance>(canSeePurchases, warehouseId, () =>
    getVendorBalance(warehouseId),
  );
  const products = useLoad<WarehouseProduct[]>(
    canSeeProducts,
    warehouseId,
    async () => (await listWarehouseProducts(warehouseId)).data,
  );

  const money = (minor: number): ReactNode => (
    <span className="tabular-nums" dir="ltr">
      {formatMoney(minor, locale)}
    </span>
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {balance === null ? null : (
          <Card>
            <CardContent className="flex flex-col gap-2 p-4">
              <span className="flex items-center gap-2 text-sm text-muted-foreground">
                <Wallet className="h-4 w-4" aria-hidden="true" />
                {t("vendorDetail.bought")}
              </span>
              {balance.kind === "loading" ? <LoadingState className="p-0" /> : null}
              {balance.kind === "error" ? (
                <p className="text-sm text-muted-foreground">{t("vendorDetail.loadFailed")}</p>
              ) : null}
              {balance.kind === "ready" ? (
                <>
                  <span className="text-2xl font-semibold">
                    {money(
                      balance.value.owedMinor +
                        balance.value.pendingMinor +
                        balance.value.paidMinor,
                    )}
                  </span>
                  <dl className="grid grid-cols-3 gap-2 text-xs">
                    <Figure label={t("vendorDetail.paid")}>{money(balance.value.paidMinor)}</Figure>
                    <Figure label={t("vendorDetail.pending")}>
                      {money(balance.value.pendingMinor)}
                    </Figure>
                    <Figure label={t("vendorDetail.owed")}>{money(balance.value.owedMinor)}</Figure>
                  </dl>
                  {balance.value.needsPricingCount > 0 ? (
                    <p className="text-xs text-warning">
                      {t("vendorDetail.needsPricing", {
                        count: balance.value.needsPricingCount.toLocaleString(locale),
                      })}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">{t("vendorDetail.boughtHint")}</p>
                </>
              ) : null}
            </CardContent>
          </Card>
        )}

        {products === null ? null : (
          <Card>
            <CardContent className="flex flex-col gap-2 p-4">
              <span className="flex items-center gap-2 text-sm text-muted-foreground">
                <Package className="h-4 w-4" aria-hidden="true" />
                {t("vendorDetail.productCount")}
              </span>
              {products.kind === "ready" ? (
                <span className="text-2xl font-semibold tabular-nums">
                  {products.value.length.toLocaleString(locale)}
                </span>
              ) : products.kind === "loading" ? (
                <LoadingState className="p-0" />
              ) : (
                <p className="text-sm text-muted-foreground">{t("vendorDetail.loadFailed")}</p>
              )}
            </CardContent>
          </Card>
        )}
      </div>

      {products?.kind === "ready" ? (
        <section className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={showProducts}
            onClick={() => setShowProducts((v) => !v)}
            className="flex w-full items-center justify-between rounded-xl border border-border bg-card px-4 py-3 text-start text-sm font-medium hover:bg-muted/50"
          >
            {t("vendorDetail.products", { count: products.value.length.toLocaleString(locale) })}
            <ChevronDown
              aria-hidden="true"
              className={cn("h-4 w-4 transition-transform", showProducts && "rotate-180")}
            />
          </button>
          {showProducts ? (
            products.value.length === 0 ? (
              <p className="px-1 text-sm text-muted-foreground">{t("vendorDetail.noProducts")}</p>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40 text-xs text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-start font-medium">
                        {t("vendorDetail.product")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {t("vendorDetail.wholesale")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {t("vendorDetail.storePrice")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {t("vendorDetail.available")}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {products.value.map((p) => (
                      <tr key={p.id}>
                        <td className="px-3 py-2">
                          <span className="flex items-center gap-2">
                            <ProductThumb imageUrl={p.imageUrl} size="sm" />
                            <span className="font-medium">{p.name}</span>
                          </span>
                        </td>
                        <td className="px-3 py-2 text-end">
                          {p.wholesaleCostMinor === null
                            ? t("products.variant.wholesaleUnpriced")
                            : money(p.wholesaleCostMinor)}
                        </td>
                        <td className="px-3 py-2 text-end">{money(p.sellingPriceMinor)}</td>
                        <td className="px-3 py-2 text-end tabular-nums">
                          {p.availableQuantity.toLocaleString(locale)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function Figure({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <div className="flex flex-col">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{children}</dd>
    </div>
  );
}
