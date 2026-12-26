import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimKey,
  fetchPickSession,
  loadClaims,
  pickErrorMessage,
  readClaims,
  saveClaim,
  searchRoster,
  submitPicks,
  withClaim,
} from "../src/pick-client.js";
import { SessionApiError } from "../src/session.js";

const ROSTER = [
  { id: "p1", name: "김하나" },
  { id: "p2", name: "이 둘" },
  { id: "p3", name: "Kim Hana" },
];

describe("searchRoster", () => {
  it("returns nothing for a blank query so the roster is not listed wholesale", () => {
    expect(searchRoster(ROSTER, "")).toEqual([]);
    expect(searchRoster(ROSTER, "   ")).toEqual([]);
  });

  it("matches substrings ignoring case and whitespace, preserving roster order", () => {
    expect(searchRoster(ROSTER, "하나").map((p) => p.id)).toEqual(["p1"]);
    expect(searchRoster(ROSTER, "이둘").map((p) => p.id)).toEqual(["p2"]);
    expect(searchRoster(ROSTER, "HANA").map((p) => p.id)).toEqual(["p3"]);
  });

  it("keeps a full name reachable after twenty partial matches", () => {
    const partials = Array.from({ length: 20 }, (_, i) => ({ id: String(i), name: `Kim ${i}` }));
    const exact = { id: "full", name: "Kim" };
    expect(searchRoster([...partials, exact], " KIM ")).toEqual([...partials.slice(0, 19), exact]);
  });

  it("keeps earlier full matches and replaces only the last partial match", () => {
    const names = ["김민수", "김민", "김민지", "김 민"];
    const roster = names.map((name, i) => ({ id: String(i), name }));
    expect(searchRoster(roster, "김민", 3).map((p) => p.id)).toEqual(["0", "1", "3"]);
  });

  it("caps the result count", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `x${i}`, name: `김${i}` }));
    expect(searchRoster(many, "김", 5)).toHaveLength(5);
  });
});

describe("claim storage", () => {
  it("keys claims per session", () => {
    expect(claimKey("s1")).not.toBe(claimKey("s2"));
  });

  it("round-trips claims per participant", () => {
    const raw = JSON.stringify(withClaim({}, "p1", { claimToken: "t1", prizeIds: ["a", "b"] }));
    expect(readClaims(raw)).toEqual({ p1: { claimToken: "t1", prizeIds: ["a", "b"] } });
  });

  it("tolerates missing, corrupt, and malformed payloads", () => {
    expect(readClaims(null)).toEqual({});
    expect(readClaims("{not json")).toEqual({});
    expect(readClaims("[1,2]")).toEqual({});
    expect(
      readClaims(
        JSON.stringify({
          ok: { claimToken: "t", prizeIds: ["a", 3] },
          noToken: { prizeIds: ["a"] },
          emptyToken: { claimToken: "", prizeIds: [] },
          nullish: null,
        }),
      ),
    ).toEqual({ ok: { claimToken: "t", prizeIds: ["a"] } });
  });

  it("replaces a participant's claim without touching others", () => {
    const claims = { p1: { claimToken: "t1", prizeIds: ["a"] } };
    const next = withClaim(claims, "p2", { claimToken: "t2", prizeIds: ["b"] });
    expect(next).toEqual({ ...claims, p2: { claimToken: "t2", prizeIds: ["b"] } });
    expect(claims).toEqual({ p1: { claimToken: "t1", prizeIds: ["a"] } });
  });
});

describe("participant edit token storage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports when the device cannot save an accepted submission", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem() {
        throw new DOMException("Storage full", "QuotaExceededError");
      },
    });

    expect(saveClaim("s", "p1", { claimToken: "ta", prizeIds: ["a"] })).toBe(false);
  });

  it("reloads the last edit across legacy and current tabs for each participant", () => {
    const original = { claimToken: "ta", prizeIds: ["x"] };
    const other = { claimToken: "tb", prizeIds: ["x"] };
    const legacy = { p1: original, p2: other };
    const store = new Map([[claimKey("s"), JSON.stringify(legacy)]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });

    const current = { ...original, prizeIds: ["y"] };
    const currentOther = { ...other, prizeIds: ["y"] };
    saveClaim("s", "p1", current);
    saveClaim("s", "p2", currentOther);

    // The pre-deployment tab writes back its entire stale roster on an edit.
    const last = { ...original, prizeIds: ["z"] };
    store.set(claimKey("s"), JSON.stringify({ ...legacy, p1: last }));
    expect(loadClaims("s", ROSTER)).toEqual({ p1: last, p2: currentOther });

    saveClaim("s", "p1", current);
    expect(loadClaims("s", ROSTER)).toEqual({ p1: current, p2: currentOther });
  });

  it("keeps each submission and gives edits precedence over legacy picks in its session", () => {
    const a = { claimToken: "ta", prizeIds: ["a"] };
    const b = { claimToken: "tb", prizeIds: ["b"] };
    const edited = { ...a, prizeIds: ["c"] };
    const legacy = JSON.stringify({ p1: a });
    const store = new Map([["club-draw:pick:s", legacy]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });

    expect(loadClaims("s", ROSTER)).toEqual({ p1: a });
    expect(saveClaim("s", "p1", edited)).toBe(true);
    saveClaim("s", "p2", b);
    expect(loadClaims("s", ROSTER)).toEqual({ p1: edited, p2: b });
    expect(loadClaims("other", ROSTER)).toEqual({});
    expect(store.get(claimKey("s"))).toBe(legacy);
  });
});

const respond = (status: number, body: unknown) => () =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

describe("fetchPickSession", () => {
  it("rejects a malformed body instead of rendering it", async () => {
    await expect(fetchPickSession(respond(200, { closed: false }), "s")).rejects.toMatchObject({
      code: "bad-response",
    });
  });
});

describe("submitPicks", () => {
  it("surfaces the server error code", async () => {
    await expect(
      submitPicks(respond(409, { error: "session-closed" }), "s", {
        participantId: "p1",
        prizeIds: ["a"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "session-closed" });
  });
});

describe("pickErrorMessage", () => {
  it("gives participant-facing text for each contract error", () => {
    for (const code of [
      "network",
      "not-found",
      "session-closed",
      "already-submitted",
      "bad-claim",
      "too-many",
      "unknown-prize",
      "unknown-participant",
      "empty",
    ]) {
      expect(pickErrorMessage(new SessionApiError(400, code))).not.toMatch(/서버 오류/);
    }
    expect(pickErrorMessage(new SessionApiError(500, "boom"))).toContain("500");
    expect(pickErrorMessage(new Error("x"))).toBeTruthy();
  });
});
