import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchLike, SessionPayload } from "../src/session.js";
import {
  attemptStep,
  closeRound,
  confirmDiscard,
  deleteRound,
  openRound,
  pullRound,
} from "../src/session-flow.js";
import {
  type AppState,
  applyBackupData,
  defaultState,
  resetSessionState,
  saveState,
} from "../src/state.js";
import type { SessionRef } from "../src/types.js";

afterEach(() => vi.unstubAllGlobals());

const CLOSED_AT = "2026-01-02T03:04:05.000Z";
const free = () => false;

/** No draw running. `hold` and `release` are spies on what the caller stores and drops. */
const idle = () => ({ settled: () => Promise.resolve(), hold: vi.fn(), release: vi.fn() });

/** A draw that runs until `finish()`. */
function runningDraw() {
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { settled: () => done, hold: vi.fn(), release: vi.fn(), finish };
}

/** Let every already-resolved await run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function appState(): AppState {
  return {
    ...defaultState(),
    participants: [
      { id: "p1", name: "A", cumulativeWins: 0 },
      { id: "p2", name: "B", cumulativeWins: 0 },
    ],
    prizes: [{ id: "x", name: "X" }],
    picks: { x: ["p1"] },
  };
}

const payload: SessionPayload = {
  participants: [
    { id: "p1", name: "A" },
    { id: "p2", name: "B" },
  ],
  prizes: [{ id: "x", name: "X" }],
};

const handle = (closedAt: string | null = null): SessionRef => ({
  id: "s1",
  adminToken: "tok",
  closedAt,
});

const orphan: SessionRef = { ...handle(), deleteOnly: true };

/**
 * Answers one JSON body per request, in order, logging `METHOD url`. `meanwhile` runs
 * while the first request is in flight: what the operator does during the await.
 */
function server(replies: [status: number, body: unknown][], meanwhile: () => void = () => {}) {
  const calls: string[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const [status, body] = replies[calls.length]!;
    calls.push(`${init?.method} ${url}`);
    if (calls.length === 1) meanwhile();
    return new Response(JSON.stringify(body), { status });
  };
  return { fetchFn, calls };
}

const opened: [number, unknown] = [201, { sessionId: "s1", adminToken: "tok" }];
const snapshot: [number, unknown] = [200, { closedAt: CLOSED_AT, picks: { x: ["p1", "p2"] } }];
const restoreBackup = (state: AppState) =>
  applyBackupData(state, {
    participants: [{ name: "A", cumulativeWins: 0 }],
    prizes: [{ name: "X" }],
  });

describe("openRound", () => {
  it("stores the new handle and clears picks from the earlier round", async () => {
    const state = appState();
    const { fetchFn, calls } = server([opened]);
    expect(await openRound(state, fetchFn, payload, idle())).toBe("opened");
    expect(state.session).toEqual({ id: "s1", adminToken: "tok", closedAt: null });
    expect(state.picks).toEqual({});
    expect(calls).toEqual(["POST /api/session"]);
  });

  it("reuses an open attempt across rebuilt payloads only until the round resets", async () => {
    const state = appState();
    const attempts: string[] = [];
    const offline: FetchLike = async (_, init) => {
      attempts.push(JSON.parse(String(init?.body)).openToken);
      throw new TypeError("offline");
    };
    const attempt = () =>
      expect(openRound(state, offline, structuredClone(payload), idle())).rejects.toMatchObject({
        code: "network",
      });
    await attempt();
    await attempt();
    resetSessionState(state);
    await attempt();
    expect(attempts[0]).toEqual(expect.any(String));
    expect(attempts[1]).toBe(attempts[0]);
    expect(attempts[2]).not.toBe(attempts[0]);
  });

  it("still opens when only part of the roster is left", async () => {
    const state = appState();
    const { fetchFn } = server([opened], () => {
      state.participants = state.participants.filter((p) => p.id === "p2");
    });
    expect(await openRound(state, fetchFn, payload, idle())).toBe("opened");
  });

  it("deletes the orphan and applies nothing when a restore replaced the roster", async () => {
    const state = appState();
    const { fetchFn, calls } = server([opened, [200, { deleted: true }]], () =>
      restoreBackup(state),
    );
    expect(await openRound(state, fetchFn, payload, idle())).toBe("roster-replaced");
    expect(state.session).toBeNull();
    expect(calls).toEqual(["POST /api/session", "DELETE /api/session/s1"]);
  });

  it("keeps the pool until a running draw settles, but stores the handle at once", async () => {
    const state = appState();
    const draw = runningDraw();
    const { fetchFn } = server([opened]);
    const result = openRound(state, fetchFn, payload, draw);
    await flush();
    expect(state.picks).toEqual({ x: ["p1"] });
    expect(state.session).toEqual({ id: "s1", adminToken: "tok", closedAt: null });
    expect(draw.hold).toHaveBeenCalledOnce();
    draw.finish();
    expect(await result).toBe("opened");
    expect(state.picks).toEqual({});
  });

  it("saves no earlier picks with the new session while a draw still uses them", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const saved = () => {
      saveState(state);
      return [...store.values()].map((v) => JSON.parse(v));
    };
    const state = appState();
    expect(saved()).toMatchObject([{ session: null, picks: { x: ["p1"] } }]);

    const draw = runningDraw();
    const result = openRound(state, server([opened]).fetchFn, payload, draw);
    await flush();
    state.settings.sound = false; // a setting changed during the draw saves the state too
    expect(state.picks).toEqual({ x: ["p1"] });
    // Both entries: the state and the session's own handle.
    expect(saved()).toMatchObject([{ session: { id: "s1" } }, { id: "s1" }]);
    expect(saved().map((e) => e.picks)).toEqual([{}, {}]);

    draw.finish();
    await result;
    state.picks = { x: ["p2"] };
    expect(saved().map((e) => e.picks)).toEqual([{ x: ["p2"] }, { x: ["p2"] }]);
    expect(saved()[0]).not.toHaveProperty("picksExpired");
  });

  it("discards the answer and deletes the orphan after a reset", async () => {
    const state = appState();
    const draw = idle();
    const { fetchFn, calls } = server([opened, [200, { deleted: true }]], () =>
      resetSessionState(state),
    );
    expect(await openRound(state, fetchFn, payload, draw)).toBe("reset");
    expect(state.session).toBeNull();
    expect(draw.hold.mock.calls).toEqual([[orphan]]);
    expect(draw.release.mock.calls).toEqual([[orphan]]);
    expect(calls).toEqual(["POST /api/session", "DELETE /api/session/s1"]);
  });

  it("holds the orphan as delete-only during a draw and deletes it afterwards", async () => {
    const state = appState();
    const draw = runningDraw();
    const { fetchFn, calls } = server([opened, [200, { deleted: true }]], () =>
      resetSessionState(state),
    );
    const result = openRound(state, fetchFn, payload, draw);
    await flush();
    expect(calls).toEqual(["POST /api/session"]);
    expect(state.session).toEqual(orphan);
    expect(draw.hold.mock.calls).toEqual([[orphan]]);
    expect(draw.release).not.toHaveBeenCalled();
    draw.finish();
    expect(await result).toBe("reset");
    expect(state.session).toBeNull();
    expect(draw.release.mock.calls).toEqual([[orphan]]);
    expect(calls).toEqual(["POST /api/session", "DELETE /api/session/s1"]);
  });

  it("treats an answer whose prizes are all gone like a replaced roster", async () => {
    const state = appState();
    const { fetchFn, calls } = server([opened, [200, { deleted: true }]], () => {
      state.prizes = [{ id: "y", name: "Y" }];
    });
    expect(await openRound(state, fetchFn, payload, idle())).toBe("roster-replaced");
    expect(state.session).toBeNull();
    expect(calls).toEqual(["POST /api/session", "DELETE /api/session/s1"]);
  });

  it("a failed request changes nothing", async () => {
    const state = appState();
    const { fetchFn } = server([[400, { error: "invalid-prizes" }]]);
    await expect(openRound(state, fetchFn, payload, idle())).rejects.toMatchObject({
      code: "invalid-prizes",
    });
    expect(state).toEqual(appState());
  });
});

describe("closeRound", () => {
  it("stamps the server's closing time on the handle", async () => {
    const s = handle();
    const { fetchFn } = server([[200, { closedAt: CLOSED_AT }]]);
    expect(await closeRound(fetchFn, s, free)).toBe("closed");
    expect(s.closedAt).toBe(CLOSED_AT);
  });

  it("sends no request while a draw is running, and closes once it has settled", async () => {
    const s = handle();
    const { fetchFn, calls } = server([[200, { closedAt: CLOSED_AT }]]);
    expect(await closeRound(fetchFn, s, () => true)).toBe("draw-locked");
    expect(calls).toEqual([]);
    expect(s.closedAt).toBeNull();
    expect(await closeRound(fetchFn, s, free)).toBe("closed");
    expect(calls).toEqual(["POST /api/session/s1/close"]);
  });
});

describe("pullRound", () => {
  it("applies the snapshot and counts distinct pickers", async () => {
    const s = handle(CLOSED_AT);
    const state = { ...appState(), session: s };
    expect(await pullRound(state, server([snapshot]).fetchFn, s, free)).toEqual({
      kind: "applied",
      pickers: 2,
    });
    expect(state.picks).toEqual({ x: ["p1", "p2"] });
    expect(s.closedAt).toBe(CLOSED_AT);
  });

  it("applies nothing once a reset dropped the handle", async () => {
    const s = handle(CLOSED_AT);
    const state = { ...appState(), session: s };
    const { fetchFn } = server([snapshot], () => resetSessionState(state));
    expect(await pullRound(state, fetchFn, s, free)).toEqual({ kind: "stale" });
    expect(state.picks).toEqual({});
  });

  it("sends no request while a draw is running, and pulls once it has settled", async () => {
    const s = handle(CLOSED_AT);
    const state = { ...appState(), session: s };
    const { fetchFn, calls } = server([snapshot]);
    expect(await pullRound(state, fetchFn, s, () => true)).toEqual({ kind: "draw-locked" });
    expect(calls).toEqual([]);
    expect(await pullRound(state, fetchFn, s, free)).toMatchObject({ kind: "applied" });
    expect(calls).toEqual(["GET /api/session/s1/snapshot"]);
  });

  it("applies nothing to a draw that started meanwhile", async () => {
    const s = handle();
    const state = { ...appState(), session: s };
    let drawing = false;
    const { fetchFn } = server([snapshot], () => {
      drawing = true;
    });
    expect(await pullRound(state, fetchFn, s, () => drawing)).toEqual({ kind: "draw-locked" });
    expect(state.picks).toEqual({ x: ["p1"] });
    expect(s.closedAt).toBeNull();
  });
});

describe("deleteRound", () => {
  it("drops the handle and keeps the pulled picks", async () => {
    const s = handle(CLOSED_AT);
    const state = { ...appState(), session: s };
    const { fetchFn, calls } = server([[200, { deleted: true }]]);
    expect(await deleteRound(state, fetchFn, s, free)).toBe("deleted");
    expect(state.session).toBeNull();
    expect(state.picks).toEqual({ x: ["p1"] });
    expect(calls).toEqual(["DELETE /api/session/s1"]);
  });

  it("sends no request while a draw is running, and deletes once it has settled", async () => {
    const s = handle(CLOSED_AT);
    const state = { ...appState(), session: s };
    const { fetchFn, calls } = server([[200, { deleted: true }]]);
    expect(await deleteRound(state, fetchFn, s, () => true)).toBe("draw-locked");
    expect(calls).toEqual([]);
    expect(state.session).toBe(s);
    expect(await deleteRound(state, fetchFn, s, free)).toBe("deleted");
    expect(calls).toEqual(["DELETE /api/session/s1"]);
  });

  it("leaves a handle that took over meanwhile", async () => {
    const s = handle(CLOSED_AT);
    const next: SessionRef = { ...handle(), id: "s2" };
    const state: AppState = { ...appState(), session: s };
    const { fetchFn } = server([[200, { deleted: true }]], () => {
      state.session = next;
    });
    expect(await deleteRound(state, fetchFn, s, free)).toBe("stale");
    expect(state.session).toBe(next);
  });

  it("keeps the handle when the server refuses", async () => {
    const s = handle(CLOSED_AT);
    const state = { ...appState(), session: s };
    const { fetchFn } = server([[401, { error: "unauthorized" }]]);
    await expect(deleteRound(state, fetchFn, s, free)).rejects.toMatchObject({
      code: "unauthorized",
    });
    expect(state.session).toBe(s);
  });
});

describe("attemptStep", () => {
  const boom: [number, unknown] = [500, { error: "boom" }];

  it("passes a finished step and words an ordinary failure", async () => {
    const s = handle();
    const state = { ...appState(), session: s };
    expect(await attemptStep(state, async () => {})).toBeNull();
    const { fetchFn } = server([boom]);
    expect(await attemptStep(state, () => closeRound(fetchFn, s, free))).toBe(
      "서버 오류 (500 boom)",
    );
  });

  it.each([
    ["reset", resetSessionState],
    ["restore", restoreBackup],
  ])("reports a delete that fails after a %s and keeps the handle to retry", async (_, drop) => {
    const s = handle();
    const state: AppState = { ...appState(), session: s };
    const late = server([boom], () => drop(state));
    const failure = await attemptStep(state, () => deleteRound(state, late.fetchFn, s, free));
    expect(failure).toContain("서버 오류 (500 boom)");
    expect(failure).toContain("이름이 서버에 남아 있습니다");
    expect(state.session).toEqual({ ...s, deleteOnly: true });

    const kept = state.session!;
    const again = server([boom, [200, { deleted: true }]]);
    const retry = () => deleteRound(state, again.fetchFn, kept, free);
    expect(await attemptStep(state, retry)).toContain("이름이 서버에 남아 있습니다");
    expect(state.session).toBe(kept);
    expect(await attemptStep(state, retry)).toBeNull();
    expect(state.session).toBeNull();
  });

  it.each([
    ["reset", resetSessionState],
    ["restore", restoreBackup],
  ])("keeps a delete-only handle when the orphan of a %s cannot be deleted", async (_, drop) => {
    const state = appState();
    const { fetchFn, calls } = server([opened, boom, [200, { deleted: true }]], () => drop(state));
    const hooks = idle();
    const failure = await attemptStep(state, () => openRound(state, fetchFn, payload, hooks));
    expect(failure).toContain("서버 오류 (500 boom)");
    expect(failure).toContain("이름이 서버에 남아 있습니다");
    expect(state.session).toEqual(orphan);
    expect(hooks.release).not.toHaveBeenCalled();

    expect(await deleteRound(state, fetchFn, state.session!, free)).toBe("deleted");
    expect(state.session).toBeNull();
    expect(calls.slice(1)).toEqual(["DELETE /api/session/s1", "DELETE /api/session/s1"]);
  });

  it("stays silent when an open, close or pull fails after a reset", async () => {
    const s = handle();
    const steps: ((state: AppState, fetchFn: FetchLike) => Promise<unknown>)[] = [
      (state, fetchFn) => openRound(state, fetchFn, payload, idle()),
      (_, fetchFn) => closeRound(fetchFn, s, free),
      (state, fetchFn) => pullRound(state, fetchFn, s, free),
    ];
    for (const step of steps) {
      const state: AppState = { ...appState(), session: s };
      const { fetchFn } = server([boom], () => resetSessionState(state));
      expect(await attemptStep(state, () => step(state, fetchFn))).toBeNull();
      expect(state.session).toBeNull();
    }
  });
});

describe("confirmDiscard", () => {
  /** Answers yes unless `answers` says otherwise; `meanwhile` runs while the first prompt is open. */
  function operator(meanwhile: () => void = () => {}, answers: boolean[] = []) {
    const warnings: string[] = [];
    const ask = async (warning: string) => {
      warnings.push(warning);
      if (warnings.length === 1) meanwhile();
      return answers[warnings.length - 1] ?? true;
    };
    return { ask, warnings };
  }

  it("asks once when the session stays the same", async () => {
    const state = { ...appState(), session: handle() };
    const { ask, warnings } = operator();
    expect(await confirmDiscard(state, ask)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("운영자 토큰");
  });

  it("asks again with the token warning when a session arrives meanwhile", async () => {
    const state = appState();
    const { ask, warnings } = operator(() => {
      state.session = handle();
    });
    expect(await confirmDiscard(state, ask)).toBe(true);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toBe("");
    expect(warnings[1]).toContain("운영자 토큰");
  });

  it("stops when the second prompt is declined", async () => {
    const state = appState();
    const { ask } = operator(() => {
      state.session = handle();
    }, [true, false]);
    expect(await confirmDiscard(state, ask)).toBe(false);
  });

  it("does not ask again when the session was deleted meanwhile", async () => {
    const state: AppState = { ...appState(), session: handle(CLOSED_AT) };
    const { ask, warnings } = operator(() => {
      state.session = null;
    });
    expect(await confirmDiscard(state, ask)).toBe(true);
    expect(warnings).toHaveLength(1);
  });
});
