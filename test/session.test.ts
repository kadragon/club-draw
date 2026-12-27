import { describe, expect, it } from "vitest";
import { NAME_MAX } from "../src/entries.js";
import {
  buildSessionPayload,
  countPickers,
  openSession,
  pickUrl,
  pullSnapshot,
  SessionApiError,
  sessionDiscardWarning,
  sessionErrorMessage,
} from "../src/session.js";
import { makeParticipant, makePrize } from "../src/state.js";

describe("buildSessionPayload", () => {
  it("flags text the Worker cannot store before attempting to open", () => {
    const bad = { ok: false, error: "invalid-text" };
    expect(buildSessionPayload([makeParticipant("A\ud800")], [makePrize("B")])).toEqual(bad);
    expect(buildSessionPayload([makeParticipant("A")], [{ id: "\udc00", name: "B" }])).toEqual(bad);
    expect(buildSessionPayload([makeParticipant("A")], [makePrize("🎁")]).ok).toBe(true);
  });
  it("pushes local ids and names only (no carry-over, no draw flags)", () => {
    const p = { ...makeParticipant("김하나", 3), excluded: true };
    const z = { ...makePrize("A"), drawn: true, winnerId: p.id };
    expect(buildSessionPayload([p], [z])).toEqual({
      ok: true,
      payload: { participants: [{ id: p.id, name: "김하나" }], prizes: [{ id: z.id, name: "A" }] },
    });
  });

  it("rejects what the Worker would 400 on, with a reason", () => {
    const p = makeParticipant("a");
    const z = makePrize("b");
    expect(buildSessionPayload([], [z])).toEqual({ ok: false, error: "no-participants" });
    expect(buildSessionPayload([p], [])).toEqual({ ok: false, error: "no-prizes" });
    expect(buildSessionPayload([makeParticipant("  ")], [z])).toEqual({
      ok: false,
      error: "blank-name",
    });
    expect(buildSessionPayload([p], [makePrize("x".repeat(NAME_MAX + 1))])).toEqual({
      ok: false,
      error: "name-too-long",
    });
    const long = makeParticipant("x".repeat(NAME_MAX + 1));
    expect(buildSessionPayload([long], [makePrize(" ")])).toEqual({
      ok: false,
      error: "blank-name",
    });
    expect(buildSessionPayload([makeParticipant("x".repeat(100))], [z]).ok).toBe(true);
  });
});

describe("pickUrl", () => {
  it("builds the shared participant link with an encoded id", () => {
    expect(pickUrl("https://d.example", "a b")).toBe("https://d.example/pick?s=a%20b");
  });
});

describe("countPickers", () => {
  it("counts distinct participants across prizes", () => {
    expect(countPickers({ a: ["p1", "p2"], b: ["p1"], c: [] })).toBe(2);
  });
});

describe("request errors", () => {
  it("maps a thrown fetch to a network error", async () => {
    const err = await openSession(() => Promise.reject(new TypeError("offline")), {
      participants: [],
      prizes: [],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionApiError);
    expect((err as SessionApiError).code).toBe("network");
    expect(sessionErrorMessage(err)).toContain("네트워크");
  });

  it("carries the server error code and sanitizes a malformed snapshot", async () => {
    const reply = (status: number, body: unknown) => () =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));
    const err = await pullSnapshot(reply(401, { error: "unauthorized" }), "s", "t").catch(
      (e: unknown) => e,
    );
    expect((err as SessionApiError).status).toBe(401);
    expect((err as SessionApiError).code).toBe("unauthorized");

    const snap = await pullSnapshot(
      reply(200, { closedAt: "2026-09-16T00:00:00Z", picks: { a: ["p1", 7, "p1"], b: "x" } }),
      "s",
      "t",
    );
    expect(snap.picks).toEqual({ a: ["p1"] });
  });
});

describe("sessionDiscardWarning", () => {
  it("is empty without a session handle, so reset/restore prompts stay unchanged", () => {
    expect(sessionDiscardWarning(null)).toBe("");
  });

  it("warns that an open session keeps accepting picks and must be closed/deleted first", () => {
    const w = sessionDiscardWarning({ id: "s", adminToken: "t", closedAt: null });
    expect(w).toContain("접수 중");
    expect(w).toContain("운영자 토큰");
    expect(w).toContain("세션 삭제");
  });

  it("still warns for a closed session, whose server data can only be deleted with the token", () => {
    const w = sessionDiscardWarning({ id: "s", adminToken: "t", closedAt: "2026-09-17T00:00:00Z" });
    expect(w).not.toContain("접수 중");
    expect(w).toContain("운영자 토큰");
    expect(w).toContain("세션 삭제");
  });
});
