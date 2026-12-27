import { afterEach, expect, it, vi } from "vitest";
import { loadClaims, saveClaim } from "../src/pick-client.js";
import { stubClaimStorage } from "./claim-storage.js";

afterEach(() => vi.unstubAllGlobals());

const who = { id: "p", name: "Test" };
const closedResponse = () => Response.json({ error: "session-closed" }, { status: 409 });

async function openForm(onSubmit: () => Response, editSequence?: number) {
  vi.resetModules();
  vi.stubGlobal("navigator", {});
  const store = stubClaimStorage();
  let submit!: () => void;
  const closed = { hidden: true };
  const message = { textContent: "" };
  const boxes: { checked: boolean; change: () => void }[] = [];
  vi.stubGlobal("location", { search: "?s=s" });
  vi.stubGlobal("document", {
    createElement(tag: string) {
      const el = {
        checked: false,
        change() {},
        addEventListener(event: string, handler: () => void) {
          if (event === "change") el.change = handler;
        },
        append() {},
        appendChild() {},
      };
      if (tag === "input") boxes.push(el);
      return el;
    },
    getElementById(id: string) {
      if (id === "pick-closed") return closed;
      if (id === "pick-msg") return message;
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
      : onSubmit(),
  );
  await saveClaim("s", "p", { claimToken: "t", prizeIds: ["a"], editSequence });
  await import("../src/pick.js");
  await vi.waitFor(() => expect(boxes[0]?.checked).toBe(true));
  return { boxes, closed, message, store, submit };
}

it("shows another tab's newer confirmed picks when this tab learns the session closed", async () => {
  const { boxes, closed, submit } = await openForm(closedResponse);
  await saveClaim("s", "p", { claimToken: "t", prizeIds: ["b"], editSequence: 2 });
  submit();
  await vi.waitFor(() => expect(closed.hidden).toBe(false));
  expect(boxes.map((box) => box.checked)).toEqual([false, true]);
});

it("warns at quota and restores the accepted edit from memory when the session closes", async () => {
  const onSubmit = vi.fn(closedResponse).mockReturnValueOnce(Response.json({ claimToken: "t" }));
  const { boxes, closed, message, store, submit } = await openForm(onSubmit, Date.now() - 1000);
  // At capacity, an equal-size overwrite fits but adding a second key fails.
  localStorage.setItem = (key, value) => {
    const previous = store.get(key);
    if (previous === undefined || value.length > previous.length) {
      throw new DOMException("Storage full", "QuotaExceededError");
    }
    store.set(key, value);
  };
  function switchPrize() {
    for (const box of boxes) {
      box.checked = !box.checked;
      box.change();
    }
  }
  switchPrize();
  submit();
  await vi.waitFor(() => expect(message.textContent).toContain("이 기기에 저장하지 못했습니다"));
  expect(message.textContent).toContain("새로고침하지 말고");
  expect(loadClaims("s", [who]).p?.prizeIds).toEqual(["a"]);

  // Discard a rejected change on close. Only the in-memory claim remembers B.
  switchPrize();
  submit();
  await vi.waitFor(() => expect(closed.hidden).toBe(false));
  expect(boxes.map((box) => box.checked)).toEqual([false, true]);
});
