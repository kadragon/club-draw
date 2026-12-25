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

/** Wrap only at the boundaries so native Tab can reach scrollable result lists. */
export function trapTab(event: KeyboardEvent, overlay: HTMLElement): void {
  const buttons = overlay.querySelectorAll("button");
  const first = buttons[0]!;
  const last = buttons[buttons.length - 1]!;
  // Clicking static text can leave focus on the document body.
  if (overlay.contains(event.target as Node) && event.target !== (event.shiftKey ? first : last))
    return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
}
