import type { ReactNode } from "react";

/** One thing the shopper chose or wrote for a line, as the store labels it. */
export interface OrderItemOption {
  readonly label: string;
  readonly value: string;
}

/**
 * What the shopper asked for on one product: engraving text, wrapping, add-ons.
 * Never truncated — whoever prepares the product has to read all of it.
 */
export function OrderItemOptions({
  options,
}: {
  readonly options: readonly OrderItemOption[] | undefined;
}): ReactNode {
  if (options === undefined || options.length === 0) return null;
  return (
    <dl className="flex flex-col gap-1.5 rounded-lg bg-muted/50 px-3 py-2 text-xs">
      {options.map((option, index) => (
        <div key={index}>
          <dt dir="auto" className="text-muted-foreground">
            {option.label}
          </dt>
          <dd
            dir="auto"
            className="select-text whitespace-pre-line break-words font-medium text-foreground"
          >
            {option.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
