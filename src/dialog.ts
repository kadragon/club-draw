// The overlays that only show something and are then dismissed (fairness, results). One
// place for what they share: the close button, the backdrop, and where focus goes. The
// winner modal and the confirm prompt are not among them: closing those decides something.

export interface Dialog {
  isOpen(): boolean;
  /** Show it and focus its close button. Fill in the content first. */
  open(): void;
  /** Hide it and give focus back to `returnTo`; does nothing while it is hidden. */
  close(): void;
}

/** Wire `overlay` (the backdrop, with the card inside) to close by `closeBtn` or a backdrop click. */
export function createDialog(
  overlay: HTMLElement,
  closeBtn: HTMLElement,
  returnTo: HTMLElement,
): Dialog {
  trapButtonFocus(overlay);
  const isOpen = () => !overlay.hidden;
  const close = () => {
    if (!isOpen()) return;
    overlay.hidden = true;
    returnTo.focus();
  };
  closeBtn.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close(); // backdrop, not card
  });
  return {
    isOpen,
    open() {
      overlay.hidden = false;
      closeBtn.focus();
    },
    close,
  };
}

/** Keep keyboard navigation inside an overlay whose controls are buttons. */
export function trapButtonFocus(overlay: HTMLElement): void {
  overlay.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const buttons = [...overlay.querySelectorAll("button")];
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const step = event.shiftKey ? -1 : 1;
    event.preventDefault();
    buttons[(index + step + buttons.length) % buttons.length]!.focus();
  });
}
