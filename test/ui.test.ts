import { expect, it, vi } from "vitest";
import { renderParticipantList } from "../src/ui.js";

it("discards the unfinished count when replacing the roster blurs its editor", () => {
  // Chromium can dispatch blur synchronously inside replaceChildren().
  const input = {
    value: "",
    setAttribute() {},
    focus() {},
    select() {},
    onblur: null as (() => void) | null,
  };
  const list = {
    querySelector: () => input,
    replaceChildren: () => input.onblur?.(),
    appendChild() {},
  } as unknown as HTMLElement;
  vi.stubGlobal("document", {
    createElement: (tag: string) =>
      tag === "input" ? input : { setAttribute() {}, appendChild() {} },
  });
  try {
    const roster = [{ id: "a", name: "Kim", cumulativeWins: 2, excluded: false }];
    const onDone = vi.fn();
    renderParticipantList(list, roster, vi.fn(), { editingId: "a", onStart: vi.fn(), onDone });
    input.value = "9";
    renderParticipantList(list, [], vi.fn());
    expect(onDone).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
