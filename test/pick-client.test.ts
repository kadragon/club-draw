import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { stubClaimStorage } from "./claim-storage.js";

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
  // Keep host locks out of storage fakes. The interleaving case supplies its own lock manager.
  beforeEach(() => {
    vi.stubGlobal("navigator", {});
  });
  afterEach(() => vi.unstubAllGlobals());
  it("reads a newer confirmed sequence from the original participant key", async () => {
    const store = stubClaimStorage();
    const claim = { claimToken: "t", prizeIds: ["b"], editSequence: 2 };
    await saveClaim("s", "p1", claim);
    const newer = { ...claim, prizeIds: ["c"], editSequence: 3 };
    store.set('club-draw:claim:["s","p1"]', JSON.stringify({ p1: newer }));
    expect(loadClaims("s", ROSTER).p1).toEqual(newer);
  });
  it("keeps a sequenced edit after an old client stores a delayed success", async () => {
    const key = 'club-draw:claim:["s","p1"]';
    const original = { claimToken: "t", prizeIds: ["a"] };
    const store = new Map([[key, JSON.stringify({ p1: original })]]);
    stubClaimStorage(store);
    expect(loadClaims("s", ROSTER).p1).toEqual(original);
    const latest = { ...original, prizeIds: ["c"], editSequence: 2 };
    expect(await saveClaim("s", "p1", latest)).toBe(true);
    store.set(key, JSON.stringify({ p1: { ...original, prizeIds: ["b"] } }));
    expect(loadClaims("s", ROSTER).p1).toEqual(latest);
  });
  it.each([false, true])("keeps the newest overlapping save (Web Locks: %s)", async (locks) => {
    const store = new Map<string, string>();
    let queue = Promise.resolve<unknown>(undefined);
    const request = vi.fn((_name: string, action: () => unknown) => {
      queue = queue.then(action);
      return queue;
    });
    if (locks) vi.stubGlobal("navigator", { locks: { request } });
    const confirm = (prize: string, editSequence: number) =>
      saveClaim("s", "p1", { claimToken: "t", prizeIds: [prize], editSequence });
    let later: unknown;
    let interleave = true;
    stubClaimStorage(store, () => {
      if (interleave) {
        interleave = false;
        later = confirm("c", 2);
      }
    });
    const earlier = await confirm("b", 1);
    expect(await later).toBe(true);
    expect(loadClaims("s", ROSTER).p1?.prizeIds).toEqual(["c"]);
    if (locks) {
      expect(request).toHaveBeenCalledTimes(2);
      expect(earlier).toBe(true);
    } else {
      expect(earlier).toBe("stale-edit");
    }
    expect(store.size).toBe(1);
  });

  it("compacts only superseded edits and reads across changes in Web Locks support", async () => {
    const first = { claimToken: "t", prizeIds: ["a"], editSequence: 1 };
    const store = stubClaimStorage(
      new Map([['club-draw:claim:["s","p1"]:edit', JSON.stringify({ p1: first })]]),
    );
    expect(loadClaims("s", ROSTER).p1).toEqual(first);
    const other = { ...first, claimToken: "other" };
    await saveClaim("s", "p2", other);
    const latest = { ...first, prizeIds: ["c"], editSequence: 3 };
    await saveClaim("s", "p1", { ...first, editSequence: 2 });
    await saveClaim("s", "p1", latest);
    expect(store.size).toBe(3);
    vi.stubGlobal("navigator", {
      locks: { request: (_key: string, save: () => unknown) => save() },
    });
    expect(await saveClaim("s", "p1", first)).toBe("stale-edit");
    expect(loadClaims("s", ROSTER)).toEqual({ p1: latest, p2: other });
  });

  it("keeps the later confirmed selection when an earlier success arrives last", async () => {
    stubClaimStorage();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const edit = async (prize: string, delay: Promise<void>) => {
      const prizeIds = [prize];
      const result = await submitPicks(
        async () => {
          await delay;
          return Response.json({ claimToken: "t" });
        },
        "s",
        { participantId: "p1", prizeIds, claimToken: "t" },
      );
      return saveClaim("s", "p1", { ...result, prizeIds });
    };
    const earlier = edit("b", wait);
    expect(await edit("c", Promise.resolve())).toBe(true);
    release();
    expect(await earlier).toBe("stale-edit");
    expect(loadClaims("s", ROSTER).p1?.prizeIds).toEqual(["c"]);
  });

  it("only treats stored participants as submitted, including inherited property names", async () => {
    const roster = [
      { id: "constructor", name: "A" },
      { id: "__proto__", name: "B" },
    ];
    stubClaimStorage();
    expect(loadClaims("s", roster)[roster[0]!.id]).toBeUndefined();
    const claim = { claimToken: "t", prizeIds: ["a"] };
    await saveClaim("s", "__proto__", claim);
    const saved = loadClaims("s", roster);
    expect(Object.keys(saved)).toEqual(["__proto__"]);
    const next = withClaim(saved, "p1", claim);
    expect(next[roster[1]!.id]).toEqual(claim);
    expect(next[roster[0]!.id]).toBeUndefined();
  });

  it("reports when the device cannot save an accepted submission", async () => {
    const claim = { claimToken: "ta", prizeIds: ["a"] };
    const store = stubClaimStorage();
    const previous = { ...claim, editSequence: 1 };
    await saveClaim("s", "p1", previous);
    stubClaimStorage(store, () => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    expect(await saveClaim("s", "p2", claim)).toBe(false);
    expect(await saveClaim("s", "p1", { ...claim, editSequence: 2 })).toBe(false);
    expect(loadClaims("s", ROSTER)).toEqual({ p1: previous });
  });

  it("keeps each submission and gives edits precedence over legacy picks in its session", async () => {
    const a = { claimToken: "ta", prizeIds: ["a"] };
    const b = { claimToken: "tb", prizeIds: ["b"] };
    const edited = { ...a, prizeIds: ["c"] };
    const legacy = JSON.stringify({ p1: a });
    const store = new Map([["club-draw:pick:s", legacy]]);
    stubClaimStorage(store);

    expect(loadClaims("s", ROSTER)).toEqual({ p1: a });
    expect(await saveClaim("s", "p1", edited)).toBe(true);
    await saveClaim("s", "p2", b);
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
      "stale-edit",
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
