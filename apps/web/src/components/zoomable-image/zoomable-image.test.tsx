import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SideSheet } from "@/components/ui/side-sheet";
import { dictionaries, type TranslationKey } from "@/i18n/dictionaries";
import { ZoomableImage } from "./zoomable-image";

const SRC = "https://cdn.example.com/mug.jpg";
const t = (key: TranslationKey, vars?: Record<string, string | number>): string =>
  dictionaries.en[key].replace("{{name}}", String(vars?.["name"] ?? ""));
const image = <ZoomableImage src={SRC} name="Mug" t={t} className="h-10 w-10" />;
const thumb = (): HTMLElement => screen.getByRole("button", { name: "Enlarge image: Mug" });

describe("ZoomableImage", () => {
  it("opens the picture large on click, and closes it with the button", async () => {
    render(image);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await userEvent.click(thumb());
    const dialog = screen.getByRole("dialog", { name: "Mug" });
    expect(dialog.querySelector("img")).toHaveAttribute("src", SRC);
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes on a click beside the picture, not on the picture itself", async () => {
    render(image);
    await userEvent.click(thumb());
    const picture = screen.getByRole("dialog").querySelector("img") as HTMLElement;
    await userEvent.click(picture);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await userEvent.click(picture.parentElement as HTMLElement);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(["escape", "backdrop"])("leaves the panel underneath open (%s)", async (how) => {
    const onOpenChange = vi.fn();
    render(
      <SideSheet open onOpenChange={onOpenChange} title="Order 305">
        {image}
      </SideSheet>,
    );
    await userEvent.click(thumb());
    const dialog = screen.getByRole("dialog", { name: "Mug" });
    if (how === "escape") await userEvent.keyboard("{Escape}");
    else await userEvent.click(dialog.querySelector("img")?.parentElement as HTMLElement);
    expect(screen.queryByRole("dialog", { name: "Mug" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Order 305" })).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
