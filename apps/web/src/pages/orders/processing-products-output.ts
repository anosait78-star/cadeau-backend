import type { ProcessingProduct } from "@/features/orders/orders-api";
import { csvEscape } from "./orders-export";

export interface ProcessingProductsLabels {
  readonly title: string;
  readonly vendor: string;
  readonly noVendor: string;
  readonly product: string;
  readonly quantity: string;
  readonly order: string;
  readonly details: string;
}

/** Shopper text opens in Excel: a leading `=`, `+`, `-` or `@` must stay text. */
function csvCell(value: string): string {
  return csvEscape(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value);
}

/** One row per order line. Starts with a BOM, without which Excel garbles Arabic. */
export function processingProductsToCsv(
  products: readonly ProcessingProduct[],
  labels: ProcessingProductsLabels,
): string {
  const rows = products.flatMap((p) =>
    p.orders.map((o) => [
      p.warehouseName ?? labels.noVendor,
      p.name,
      String(o.quantity),
      String(o.orderNumber),
      o.options.map((x) => `${x.label}: ${x.value}`).join("\n"),
    ]),
  );
  const header = [labels.vendor, labels.product, labels.quantity, labels.order, labels.details];
  return `\uFEFF${[header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n")}`;
}

function html(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A plain page of the list, one table per vendor. Everything in it is escaped. */
export function processingProductsToHtml(
  products: readonly ProcessingProduct[],
  labels: ProcessingProductsLabels,
  dir: "rtl" | "ltr",
): string {
  const tables = groupByVendor(products).map((group) => {
    const rows = group.products.map((p) => {
      const orders = p.orders.map((o) => {
        const options = o.options
          .map((x) => `<div class="o">${html(x.label)}: <b>${html(x.value)}</b></div>`)
          .join("");
        return `<div>#${o.orderNumber} × ${o.quantity}${options}</div>`;
      });
      return `<tr><td>${html(p.name)}</td><td class="q">${p.quantity}</td><td>${orders.join("")}</td></tr>`;
    });
    return `<h2>${html(group.name ?? labels.noVendor)}</h2><table><thead><tr><th>${html(labels.product)}</th><th>${html(labels.quantity)}</th><th>${html(labels.order)}</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
  });
  return `<!doctype html><html dir="${dir}"><head><meta charset="utf-8"><title>${html(labels.title)}</title><style>
body{font:13px system-ui,sans-serif;margin:16px;color:#000}h1{font-size:18px}h2{font-size:15px;margin:18px 0 6px;break-after:avoid}
table{width:100%;border-collapse:collapse}th,td{border:1px solid #999;padding:6px;text-align:start;vertical-align:top}
tr{break-inside:avoid}.q{font-weight:700;text-align:center;width:60px}.o{white-space:pre-line;margin-inline-start:10px}
</style></head><body><h1>${html(labels.title)}</h1>${tables.join("")}</body></html>`;
}

/** Prints a page of its own, so nothing of the app behind the dialog is on paper. */
export function printHtml(page: string): void {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;visibility:hidden";
  frame.onload = () => {
    const view = frame.contentWindow;
    if (view === null) return;
    view.onafterprint = () => frame.remove();
    view.focus();
    view.print();
  };
  frame.srcdoc = page;
  document.body.appendChild(frame);
}

export interface VendorProducts {
  readonly key: string;
  /** null = lines nobody is assigned to. */
  readonly name: string | null;
  readonly products: readonly ProcessingProduct[];
}

/** By warehouse id, not name: two vendors may share one. Keeps the server's order. */
export function groupByVendor(products: readonly ProcessingProduct[]): VendorProducts[] {
  const groups = new Map<string, ProcessingProduct[]>();
  for (const product of products) {
    const key = product.warehouseId ?? "";
    groups.set(key, [...(groups.get(key) ?? []), product]);
  }
  return [...groups].map(([key, list]) => ({
    key,
    name: list[0]?.warehouseName ?? null,
    products: list,
  }));
}
