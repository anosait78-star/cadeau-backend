import { ShoppingBag, TicketPercent, Wallet } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { StatCard, StatCardSkeleton } from "@/components/ui/stat-card";
import {
  getCouponsAnalytics,
  type AnalyticsWindow,
  type CouponsSummary,
  type CouponUsageRow,
} from "@/features/analytics/analytics-api";
import { useI18n } from "@/i18n/i18n-provider";
import type { TranslationKey } from "@/i18n/dictionaries";
import { cn } from "@/lib/cn";
import { DASH, formatMoney, MoneyValue, PanelCard } from "./analytics-shared";

type CouponMetric = "orders" | "discount" | "sales";

const METRICS: readonly {
  readonly key: CouponMetric;
  readonly label: TranslationKey;
  readonly of: (row: CouponUsageRow) => number;
}[] = [
  { key: "orders", label: "analytics.coupons.byOrders", of: (row) => row.orderCount },
  { key: "discount", label: "analytics.coupons.byDiscount", of: (row) => row.discountMinor },
  { key: "sales", label: "analytics.coupons.bySales", of: (row) => row.salesMinor },
];

/** Highest first; ties go to the more used, then the bigger discount, then by code. */
function rankCoupons(rows: readonly CouponUsageRow[], metric: CouponMetric): CouponUsageRow[] {
  const of = METRICS.find((m) => m.key === metric)?.of ?? ((row) => row.orderCount);
  return [...rows].sort(
    (a, b) =>
      of(b) - of(a) ||
      b.orderCount - a.orderCount ||
      b.discountMinor - a.discountMinor ||
      a.code.localeCompare(b.code),
  );
}

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly summary: CouponsSummary };

/**
 * Which store coupons shoppers use (`GET /v1/analytics/coupons`), named as
 * they are on the store. Cancelled, returned and test orders count for none.
 */
export function CouponsTab({ window: win }: { readonly window: AnalyticsWindow }): ReactNode {
  const { t } = useI18n();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [metric, setMetric] = useState<CouponMetric>("orders");

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    void (async () => {
      try {
        const summary = await getCouponsAnalytics(win);
        if (!cancelled) setState({ kind: "ready", summary });
      } catch {
        if (!cancelled) setState({ kind: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [win]);

  const summary = state.kind === "ready" ? state.summary : null;
  const rows = useMemo(
    () => (summary === null ? null : rankCoupons(summary.rows, metric)),
    [summary, metric],
  );

  if (state.kind === "error") {
    return <p className="text-sm text-muted-foreground">{t("analytics.loadFailed")}</p>;
  }

  return (
    <div className="flex flex-col gap-4 lg:gap-5">
      <CouponStats summary={summary} />
      <div
        role="radiogroup"
        aria-label={t("analytics.vendors.rankBy")}
        className="flex flex-wrap items-center gap-2 self-start"
      >
        <span className="text-sm text-muted-foreground">{t("analytics.vendors.rankBy")}</span>
        {METRICS.map(({ key, label }) => {
          const active = metric === key;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setMetric(key)}
              className={cn(
                "h-8 rounded-lg border px-3 text-sm font-medium transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card text-foreground hover:border-primary/40",
              )}
            >
              {t(label)}
            </button>
          );
        })}
      </div>
      <PanelCard title={t("analytics.coupons.title")} hint={t("analytics.coupons.hint")}>
        {rows === null ? (
          <div className="h-56 animate-pulse rounded-xl bg-muted" aria-busy="true" />
        ) : rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {t("analytics.coupons.empty")}
          </p>
        ) : (
          <CouponTable rows={rows} />
        )}
      </PanelCard>
    </div>
  );
}

function CouponStats({ summary }: { readonly summary: CouponsSummary | null }): ReactNode {
  const { t, locale } = useI18n();
  const grid = "grid grid-cols-1 gap-3 sm:grid-cols-3 lg:gap-4";
  if (summary === null) {
    return (
      <div className={grid} aria-busy="true">
        {[0, 1, 2].map((index) => (
          <StatCardSkeleton key={index} />
        ))}
      </div>
    );
  }
  // Always the most *used* one, whatever the table below is sorted by.
  const top = rankCoupons(summary.rows, "orders")[0];
  const share =
    summary.storeOrderCount === 0 ? 0 : (summary.couponOrderCount / summary.storeOrderCount) * 100;
  return (
    <div className={grid}>
      <StatCard
        tone="primary"
        icon={TicketPercent}
        label={t("analytics.coupons.mostUsed")}
        value={
          <bdi data-testid="top-coupon" className="break-all">
            {top?.code ?? DASH}
          </bdi>
        }
        // `detail`, not `hint`: a phone hides hints, and these are the point.
        hint=""
        detail={t("analytics.coupons.usedIn", {
          count: (top?.orderCount ?? 0).toLocaleString(locale),
        })}
      />
      <StatCard
        tone="info"
        icon={ShoppingBag}
        label={t("analytics.coupons.couponOrders")}
        value={summary.couponOrderCount.toLocaleString(locale)}
        hint=""
        detail={t("analytics.coupons.share", {
          pct: share.toLocaleString(locale, { maximumFractionDigits: 1 }),
        })}
      />
      <StatCard
        tone="violet"
        icon={Wallet}
        label={t("analytics.coupons.totalDiscount")}
        value={
          <MoneyValue
            minor={summary.discountMinor}
            locale={locale}
            unit={t("analytics.currency")}
          />
        }
        hint={t("analytics.coupons.totalDiscountHint")}
      />
    </div>
  );
}

function CouponTable({ rows }: { readonly rows: readonly CouponUsageRow[] }): ReactNode {
  const { t, locale } = useI18n();
  const unit = t("analytics.currency");
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-xs text-muted-foreground">
          <th scope="col" className="w-8 py-2 text-start font-medium">
            #
          </th>
          <th scope="col" className="py-2 text-start font-medium">
            {t("analytics.coupons.coupon")}
          </th>
          <th scope="col" className="py-2 text-end font-medium">
            {t("analytics.vendors.orders")}
          </th>
          <th scope="col" className="py-2 ps-3 text-end font-medium">
            {t("analytics.coupons.discount", { unit })}
          </th>
          <th scope="col" className="py-2 ps-3 text-end font-medium">
            {t("analytics.coupons.sales", { unit })}
          </th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border">
        {rows.map((row, index) => (
          <tr key={row.code}>
            <td className="py-2.5 tabular-nums text-muted-foreground">
              {(index + 1).toLocaleString(locale)}
            </td>
            <td className="py-2.5 font-medium text-foreground">
              <bdi className="break-all">{row.code}</bdi>
            </td>
            <td className="py-2.5 text-end font-semibold tabular-nums">
              {row.orderCount.toLocaleString(locale)}
            </td>
            <td className="whitespace-nowrap py-2.5 ps-3 text-end tabular-nums">
              {formatMoney(row.discountMinor, locale)}
            </td>
            <td className="whitespace-nowrap py-2.5 ps-3 text-end tabular-nums">
              {formatMoney(row.salesMinor, locale)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
