import { useState, type ReactNode } from "react";
import type { Translate } from "@/components/i18n/translate-type";
import { ImageLightbox } from "@/features/messaging/image-lightbox";
import { cn } from "@/lib/cn";

/**
 * A small product picture that opens full-screen when pressed. `className`
 * sizes and shapes it, exactly as it would a plain `<img>`, so it drops into a
 * row without moving anything.
 */
export function ZoomableImage({
  src,
  name,
  t,
  className,
  testId,
  onError,
}: {
  readonly src: string;
  /** What is pictured; names the button and the enlarged view. */
  readonly name: string;
  readonly t: Translate;
  readonly className?: string;
  readonly testId?: string;
  readonly onError?: () => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label={t("productImage.enlarge", { name })}
        onClick={() => setOpen(true)}
        className={cn(
          "block shrink-0 cursor-zoom-in overflow-hidden rounded-lg border border-border",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        <img
          src={src}
          alt=""
          loading="lazy"
          className="h-full w-full object-cover"
          data-testid={testId}
          onError={onError}
        />
      </button>
      {open ? (
        <ImageLightbox
          attachments={[{ url: src }]}
          index={0}
          onIndexChange={() => {}}
          onClose={() => setOpen(false)}
          title={name}
          closeLabel={t("messaging.lightbox.close")}
          previousLabel={t("messaging.lightbox.previous")}
          nextLabel={t("messaging.lightbox.next")}
        />
      ) : null}
    </>
  );
}
