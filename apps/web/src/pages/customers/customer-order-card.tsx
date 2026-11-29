import { useState } from "react";
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { StarRatingDisplay } from "@/components/ui/star-rating";
import type { CustomerOrder } from "@/features/customers/customers-api";
import type { TranslationKey } from "@/i18n/dictionaries";
import { useI18n } from "@/i18n/i18n-provider";
import { cn } from "@/lib/cn";
import { formatMoney } from "@/lib/format-money";

/**
 * One order in a customer's purchase history: a one-line summary that expands
 * into what was bought — each product, its quantity, unit price and line
 * total — then subtotal, shipping, discount and the order total.
 */
export function CustomerOrderCard({ order }: { order: CustomerOrder }): ReactNode {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const money = (minor: number): ReactNode => (
    <span className="tabular-nums" dir="ltr">
      {formatMoney(minor, locale)}
    </span>
  );

  return (
    <li className="rounded-md bg-muted/40 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-start"
        >
          <ChevronDown
            aria-hidden
            className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")}
          />
          <span className="flex flex-col">
            <span className="font-medium">
              #{order.orderNumber} · {t(`orders.status.${order.status}` as TranslationKey)}
            </span>
            <span className="text-xs text-muted-foreground">
              {money(order.total)} · {new Date(order.createdAt).toLocaleDateString(locale)}
            </span>
          </span>
        </button>
        {order.review === null ? (
          <span className="text-xs text-muted-foreground">
            {t("customers.purchaseHistory.noReview")}
          </span>
        ) : (
          <StarRatingDisplay value={order.review.averageRating} />
        )}
      </div>

      {open ? (
        <div className="border-t border-border px-3 py-2">
          {order.items.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("customers.purchaseHistory.noItems")}
            </p>
          ) : (
            <table className="w-full text-xs">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="py-1 text-start font-normal">
                    {t("customers.purchaseHistory.product")}
                  </th>
                  <th className="py-1 text-center font-normal">
                    {t("customers.purchaseHistory.quantity")}
                  </th>
                  <th className="py-1 text-end font-normal">
                    {t("customers.purchaseHistory.unitPrice")}
                  </th>
                  <th className="py-1 text-end font-normal">
                    {t("customers.purchaseHistory.lineTotal")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {order.items.map((line) => (
                  <tr key={line.id} className="border-t border-border/60">
                    <td className="py-1 pe-2">{line.name}</td>
                    <td className="py-1 text-center tabular-nums">{line.quantity}</td>
                    <td className="py-1 text-end">{money(line.unitPrice)}</td>
                    <td className="py-1 text-end">{money(line.lineTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <dl className="mt-2 flex flex-col gap-0.5 border-t border-border pt-2 text-xs">
            <TotalRow label={t("customers.purchaseHistory.subtotal")}>
              {money(order.subtotal)}
            </TotalRow>
            <TotalRow label={t("customers.purchaseHistory.shipping")}>
              {money(order.shippingFee)}
            </TotalRow>
            {order.discount > 0 ? (
              <TotalRow label={t("customers.purchaseHistory.discount")}>
                {money(order.discount)}
              </TotalRow>
            ) : null}
            <TotalRow label={t("customers.purchaseHistory.total")} strong>
              {money(order.total)}
            </TotalRow>
          </dl>
        </div>
      ) : null}
    </li>
  );
}

function TotalRow({
  label,
  strong = false,
  children,
}: {
  label: string;
  strong?: boolean;
  children: ReactNode;
}): ReactNode {
  return (
    <div className={cn("flex justify-between", strong && "font-semibold")}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
