import { Store, TrendingDown, TrendingUp } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  getVendorsAnalytics,
  type AnalyticsWindow,
  type VendorPerformanceRow,
} from "@/features/analytics/analytics-api";
import { rankVendors, type VendorMetric } from "@/features/analytics/vendor-ranking";
import { useI18n } from "@/i18n/i18n-provider";
import { cn } from "@/lib/cn";
import { formatMoney, PanelCard } from "./analytics-shared";

/** How many vendors each ranking shows. */
const RANK_SIZE = 5;

const METRICS: readonly VendorMetric[] = ["value", "count"];

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly rows: readonly VendorPerformanceRow[] };

/**
 * Vendor sales for the picked window (`GET /v1/analytics/vendors`): the
 * best- and worst-selling vendors, ranked by sales value or by number of
 * orders. Vendors with no sales still count, so the lowest ranking is honest.
 * Cancelled and returned orders count towards none of it.
 */
export function VendorsTab({ window: win }: { readonly window: AnalyticsWindow }): ReactNode {
  const { t } = useI18n();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [metric, setMetric] = useState<VendorMetric>("value");

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    void (async () => {
      try {
        const summary = await getVendorsAnalytics(win);
        if (!cancelled) setState({ kind: "ready", rows: summary.rows });
      } catch {
        if (!cancelled) setState({ kind: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [win]);

  const ranked = useMemo(
    () => (state.kind === "ready" ? rankVendors(state.rows, metric, RANK_SIZE) : null),
    [state, metric],
  );

  if (state.kind === "error") {
    return <p className="text-sm text-muted-foreground">{t("analytics.loadFailed")}</p>;
  }

  return (
    <div className="flex flex-col gap-4 lg:gap-5">
      <div
        role="radiogroup"
        aria-label={t("analytics.vendors.rankBy")}
        className="flex items-center gap-2 self-start"
      >
        <span className="text-sm text-muted-foreground">{t("analytics.vendors.rankBy")}</span>
        {METRICS.map((key) => {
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
              {t(key === "value" ? "analytics.vendors.byValue" : "analytics.vendors.byCount")}
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:gap-5">
        <VendorPanel
          rows={ranked === null ? null : ranked.top}
          title={t("analytics.vendors.top")}
          hint={t("analytics.vendors.topHint")}
          tone="top"
        />
        <VendorPanel
          rows={ranked === null ? null : ranked.bottom}
          title={t("analytics.vendors.bottom")}
          hint={t("analytics.vendors.bottomHint")}
          tone="bottom"
        />
      </div>
    </div>
  );
}

const PANEL_TONES = {
  top: { header: "bg-success/8", icon: "bg-success/12 text-success", Icon: TrendingUp },
  bottom: {
    header: "bg-destructive/8",
    icon: "bg-destructive/12 text-destructive",
    Icon: TrendingDown,
  },
} as const;

function VendorPanel({
  rows,
  title,
  hint,
  tone,
}: {
  readonly rows: readonly VendorPerformanceRow[] | null;
  readonly title: string;
  readonly hint: string;
  readonly tone: "top" | "bottom";
}): ReactNode {
  const { t, locale } = useI18n();
  const style = PANEL_TONES[tone];
  const Icon = style.Icon;

  return (
    <PanelCard
      title={title}
      hint={hint}
      headerClassName={style.header}
      icon={
        <span
          aria-hidden="true"
          className={cn(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl",
            style.icon,
          )}
        >
          <Icon className="h-5 w-5" />
        </span>
      }
    >
      {rows === null ? (
        <div className="h-56 animate-pulse rounded-xl bg-muted" aria-busy="true" />
      ) : rows.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {t("analytics.vendors.empty")}
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th scope="col" className="w-8 py-2 text-start font-medium">
                #
              </th>
              <th scope="col" className="py-2 text-start font-medium">
                {t("analytics.vendors.vendor")}
              </th>
              <th scope="col" className="py-2 text-end font-medium">
                {t("analytics.vendors.orders")}
              </th>
              <th scope="col" className="hidden py-2 text-end font-medium sm:table-cell">
                {t("analytics.products.unitsShort")}
              </th>
              <th scope="col" className="whitespace-nowrap py-2 text-end font-medium">
                {t("analytics.products.revenueWithUnit", { unit: t("analytics.currency") })}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row, index) => (
              <tr key={row.vendorId}>
                <td className="py-2.5 tabular-nums text-muted-foreground">
                  {(index + 1).toLocaleString(locale)}
                </td>
                <td className="py-2.5">
                  <span className="flex min-w-0 items-center gap-2">
                    <Store className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate font-medium text-foreground">{row.vendorName}</span>
                  </span>
                </td>
                <td className="py-2.5 text-end tabular-nums">
                  {row.orderCount.toLocaleString(locale)}
                </td>
                <td className="hidden py-2.5 text-end tabular-nums sm:table-cell">
                  {row.unitsSold.toLocaleString(locale)}
                </td>
                <td className="whitespace-nowrap py-2.5 text-end font-semibold tabular-nums">
                  {formatMoney(row.revenueMinor, locale)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </PanelCard>
  );
}
