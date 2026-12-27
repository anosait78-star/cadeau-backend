/** One thing the shopper chose or wrote for a line, as the storefront labels it. */
export interface OrderItemOption {
  readonly label: string;
  readonly value: string;
}

/** Reads the stored JSON; anything that is not a label/value pair is dropped. */
export function parseItemOptions(raw: unknown): OrderItemOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { label, value } = entry as Record<string, unknown>;
    return typeof label === "string" && typeof value === "string" ? [{ label, value }] : [];
  });
}

/**
 * Editing an order's items replaces its rows, and the edit form knows nothing
 * of the shopper's choices. Each new line takes them from the line of the same
 * product it replaces, one for one, so changing a quantity never loses an
 * engraving text.
 */
export function carryOptions<T extends { readonly variantId: string }>(
  lines: readonly T[],
  previous: readonly { readonly variantId: string; readonly options: unknown }[],
): (T & { readonly options?: readonly OrderItemOption[] })[] {
  const left = [...previous];
  return lines.map((line) => {
    const index = left.findIndex((old) => old.variantId === line.variantId);
    if (index === -1) return line;
    const options = parseItemOptions(left.splice(index, 1)[0]?.options);
    return options.length === 0 ? line : { ...line, options };
  });
}
