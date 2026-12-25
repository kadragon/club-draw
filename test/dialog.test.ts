import { describe, expect, it } from "vitest";
import { createDialog } from "../src/dialog.js";

/** Runs in the `node` environment: just the element parts the module uses. */
function page() {
  let focused = "";
  const element = (name: string) => {
    const listeners: ((e: { target: unknown }) => void)[] = [];
    const el = {
      hidden: true,
      focus: () => {
        focused = name;
      },
      addEventListener: (_: string, l: (e: { target: unknown }) => void) => void listeners.push(l),
    };
    /** A click on `target`, as it reaches this element. */
    const click = (target: unknown = el) => {
      for (const l of listeners) l({ target });
    };
    return { el: el as unknown as HTMLElement, click };
  };
  const overlay = element("overlay");
  const closeBtn = element("close");
  const opener = element("opener");
  const dialog = createDialog(overlay.el, closeBtn.el, opener.el);
  return { dialog, overlay, closeBtn, focused: () => focused };
}

describe("createDialog", () => {
  it("opens with focus on the close button", () => {
    const { dialog, overlay, focused } = page();
    expect(dialog.isOpen()).toBe(false);
    dialog.open();
    expect(dialog.isOpen()).toBe(true);
    expect(overlay.el.hidden).toBe(false);
    expect(focused()).toBe("close");
  });

  it.each(["close()", "the close button", "the backdrop"])("%s hides it, focus goes back", (by) => {
    const { dialog, overlay, closeBtn, focused } = page();
    dialog.open();
    if (by === "close()") dialog.close();
    else if (by === "the backdrop") overlay.click();
    else closeBtn.click();
    expect(overlay.el.hidden).toBe(true);
    expect(focused()).toBe("opener");
  });

  it("stays open on a click inside the card", () => {
    const { dialog, overlay, focused } = page();
    dialog.open();
    overlay.click({});
    expect(dialog.isOpen()).toBe(true);
    expect(focused()).toBe("close");
  });

  it("closing a hidden dialog moves no focus", () => {
    const { dialog, focused } = page();
    dialog.close();
    expect(focused()).toBe("");
  });
});
