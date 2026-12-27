import { afterEach, expect, it, vi } from "vitest";
import { saveClaim } from "../src/pick-client.js";

afterEach(() => vi.unstubAllGlobals());

it("shows another tab's newer confirmed picks when this tab learns the session closed", async () => {
  vi.stubGlobal("navigator", {});
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const who = { id: "p", name: "Test" };
  let submit!: () => void;
  const closed = { hidden: true };
  const boxes: { checked: boolean }[] = [];
  vi.stubGlobal("location", { search: "?s=s" });
  vi.stubGlobal("document", {
    createElement(tag: string) {
      const el = { checked: false, addEventListener() {}, append() {}, appendChild() {} };
      if (tag === "input") boxes.push(el);
      return el;
    },
    getElementById(id: string) {
      if (id === "pick-closed") return closed;
      return {
        addEventListener(_event: string, handler: () => void) {
          if (id === "pick-submit") submit = handler;
        },
        replaceChildren() {},
        querySelectorAll: () => boxes,
      };
    },
  });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) =>
    init.method === "GET"
      ? Response.json({
          closed: false,
          participants: [who],
          prizes: [
            { id: "a", name: "A" },
            { id: "b", name: "B" },
          ],
        })
      : Response.json({ error: "session-closed" }, { status: 409 }),
  );
  await saveClaim("s", "p", { claimToken: "t", prizeIds: ["a"] });
  await import("../src/pick.js");
  await vi.waitFor(() => expect(boxes[0]?.checked).toBe(true));
  await saveClaim("s", "p", { claimToken: "t", prizeIds: ["b"], editSequence: 2 });
  submit();
  await vi.waitFor(() => expect(closed.hidden).toBe(false));
  expect(boxes.map((box) => box.checked)).toEqual([false, true]);
});
