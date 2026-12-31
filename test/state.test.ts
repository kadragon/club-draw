import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { candidatesFor } from "../src/draw.js";
import { countPickers } from "../src/session.js";
import { deleteRound, displacedNotice } from "../src/session-flow.js";
import {
  type AppState,
  applyBackupData,
  canDeleteParticipant,
  DEFAULT_SETTINGS,
  defaultState,
  dropDeletedSession,
  dropHandle,
  forgetDeleted,
  hasDisplacedSession,
  loadState,
  nextLeftHandle,
  normalizeWins,
  readPicks,
  recordWin,
  resetSessionState,
  SPIN_MS_MAX,
  SPIN_MS_MIN,
  saveLeftHandle,
  saveState,
  setParticipantWins,
} from "../src/state.js";
import type { Participant, Prize } from "../src/types.js";

const p = (id: string, over: Partial<Participant> = {}): Participant => ({
  id,
  name: id,
  cumulativeWins: 0,
  excluded: false,
  ...over,
});

describe("canDeleteParticipant", () => {
  it("allows deleting a participant who has not won this session", () => {
    const participants = [p("a"), p("b")];
    const prizes: Prize[] = [{ id: "z1", name: "gift" }];
    expect(canDeleteParticipant({ participants, prizes }, "a")).toBe(true);
  });

  it("blocks a participant flagged excluded (session winner)", () => {
    const participants = [p("a", { excluded: true })];
    expect(canDeleteParticipant({ participants, prizes: [] }, "a")).toBe(false);
  });

  it("blocks a participant referenced by a drawn prize even if excluded was cleared", () => {
    const participants = [p("a")];
    const prizes: Prize[] = [{ id: "z1", name: "gift", drawn: true, winnerId: "a" }];
    expect(canDeleteParticipant({ participants, prizes }, "a")).toBe(false);
  });

  it("does not block a bystander when someone else won", () => {
    const participants = [p("a", { excluded: true }), p("b")];
    const prizes: Prize[] = [{ id: "z1", name: "gift", drawn: true, winnerId: "a" }];
    expect(canDeleteParticipant({ participants, prizes }, "b")).toBe(true);
  });

  it("allows deleting an unknown id (already gone — nothing to protect)", () => {
    expect(canDeleteParticipant({ participants: [], prizes: [] }, "ghost")).toBe(true);
  });
});

// ── loadState ───────────────────────────────────────────────────────────────
// Runs in the `node` test environment (vite.config.ts), so localStorage is stubbed.
const KEY = "club-draw:v1";
let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
});

const put = (payload: unknown) => store.set(KEY, JSON.stringify(payload));

describe("loadState", () => {
  it("returns the default state when nothing is persisted", () => {
    expect(loadState()).toEqual(defaultState());
  });

  it("returns the default state on unparseable JSON", () => {
    store.set(KEY, "{not json");
    expect(loadState()).toEqual(defaultState());
  });

  it("returns the default state on a non-object payload", () => {
    put([1, 2, 3]);
    expect(loadState()).toEqual(defaultState());
  });

  it("clamps a negative cumulativeWins to 0 (a negative value would INVERT the handicap)", () => {
    put({ participants: [{ id: "a", name: "A", cumulativeWins: -5 }] });
    expect(loadState().participants[0]?.cumulativeWins).toBe(0);
  });

  it("floors a fractional cumulativeWins and defaults a non-numeric one to 0", () => {
    put({
      participants: [
        { id: "a", name: "A", cumulativeWins: 2.9 },
        { id: "b", name: "B", cumulativeWins: "oops" },
        { id: "c", name: "C" },
      ],
    });
    expect(loadState().participants.map((p) => p.cumulativeWins)).toEqual([2, 0, 0]);
  });

  it("drops non-object entries and coerces missing participant fields", () => {
    put({ participants: [null, "x", { name: 42 }] });
    const [only, ...rest] = loadState().participants;
    expect(rest).toEqual([]);
    expect(only?.name).toBe("42");
    expect(only?.id).toBeTruthy(); // generated
    expect(only?.excluded).toBe(false);
  });

  it("falls back to empty arrays when the collections are not arrays", () => {
    put({ participants: {}, prizes: "nope", records: 7 });
    const s = loadState();
    expect([s.participants, s.prizes, s.records]).toEqual([[], [], []]);
  });

  it("keeps a spinMs inside the supported range", () => {
    put({ settings: { spinMs: 7500, sound: false } });
    expect(loadState().settings).toEqual({
      spinMs: 7500,
      sound: false,
      mode: "all",
      method: "wheel",
    });
  });

  it("clamps spinMs to the SPIN_MS bounds and falls back on a non-finite value", () => {
    put({ settings: { spinMs: SPIN_MS_MIN - 1 } });
    expect(loadState().settings.spinMs).toBe(SPIN_MS_MIN);
    put({ settings: { spinMs: SPIN_MS_MAX + 1 } });
    expect(loadState().settings.spinMs).toBe(SPIN_MS_MAX);
    put({ settings: { spinMs: "fast" } });
    expect(loadState().settings.spinMs).toBe(DEFAULT_SETTINGS.spinMs);
  });

  it("defaults a missing settings block", () => {
    put({ participants: [] });
    expect(loadState().settings).toEqual(DEFAULT_SETTINGS);
  });

  it("ignores a legacy persisted baseSlots key (base is always recomputed)", () => {
    put({ baseSlots: 99, participants: [{ id: "a", name: "A", cumulativeWins: 1 }] });
    expect(loadState()).not.toHaveProperty("baseSlots");
  });

  it("preserves prize winner links and records", () => {
    put({
      prizes: [{ id: "z", name: "gift", drawn: true, winnerId: "a" }],
      records: [{ prize: "gift", winner: "A", winnerId: "a", at: "2026-01-01T00:00:00.000Z" }],
    });
    const s = loadState();
    expect(s.prizes[0]).toEqual({ id: "z", name: "gift", drawn: true, winnerId: "a" });
    expect(s.records[0]?.winnerId).toBe("a");
  });
});

describe("normalizeWins", () => {
  it("clamps a negative carry-over to 0", () => {
    expect(normalizeWins(-3)).toBe(0);
  });

  it("floors a fractional value", () => {
    expect(normalizeWins(2.9)).toBe(2);
  });

  it("falls back to 0 for NaN", () => {
    expect(normalizeWins(Number.NaN)).toBe(0);
  });

  it("passes a non-negative integer through", () => {
    expect(normalizeWins(4)).toBe(4);
  });

  it("treats an infinite count as junk, not as the heaviest handicap", () => {
    expect(normalizeWins(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("setParticipantWins", () => {
  it("updates only the named participant and leaves the input untouched", () => {
    const participants = [p("a", { cumulativeWins: 1 }), p("b", { cumulativeWins: 2 })];
    const next = setParticipantWins(participants, "a", 5);
    expect(next.map((x) => x.cumulativeWins)).toEqual([5, 2]);
    expect(participants[0]!.cumulativeWins).toBe(1);
  });

  it("normalizes the entered value", () => {
    const next = setParticipantWins([p("a", { cumulativeWins: 1 })], "a", -2);
    expect(next[0]!.cumulativeWins).toBe(0);
  });

  it("returns the original array for an unknown id", () => {
    const participants = [p("a")];
    expect(setParticipantWins(participants, "zz", 3)).toBe(participants);
  });

  it("returns the original array when the value is unchanged", () => {
    const participants = [p("a", { cumulativeWins: 2 })];
    expect(setParticipantWins(participants, "a", 2.4)).toBe(participants);
  });

  it("preserves the excluded flag", () => {
    const next = setParticipantWins([p("a", { excluded: true })], "a", 3);
    expect(next[0]!.excluded).toBe(true);
  });
});

// ── preference mode schema (mode / picks / session) ─────────────────────────

describe("loadState — preference mode fields", () => {
  it("loads a pre-v2 payload with no mode/picks/session as the all-participants default", () => {
    put({
      participants: [{ id: "a", name: "A", cumulativeWins: 0 }],
      prizes: [{ id: "z1", name: "gift" }],
      settings: { spinMs: 5000, sound: true },
      records: [],
    });
    const s = loadState();
    expect(s.settings.mode).toBe("all");
    expect(s.picks).toEqual({});
    expect(s.session).toBeNull();
  });

  it("round-trips a preference-mode payload", () => {
    put({
      participants: [],
      prizes: [],
      settings: { spinMs: 5000, sound: true, mode: "preference" },
      records: [],
      picks: { z1: ["a", "b"], z2: [] },
      session: { id: "s1", adminToken: "t1", closedAt: "2026-09-16T00:00:00.000Z" },
    });
    const s = loadState();
    expect(s.settings.mode).toBe("preference");
    expect(s.picks).toEqual({ z1: ["a", "b"], z2: [] });
    expect(s.session).toEqual({
      id: "s1",
      adminToken: "t1",
      closedAt: "2026-09-16T00:00:00.000Z",
    });
  });

  it("falls back to all mode on an unrecognized mode string", () => {
    put({ settings: { spinMs: 5000, sound: true, mode: "roulette-supreme" } });
    expect(loadState().settings.mode).toBe("all");
  });

  it("keeps __proto__ as a prize key through counting, save, reload and preference selection", () => {
    const prizeId = "__proto__";
    const picks = readPicks({ [prizeId]: ["a", null, "a", 7], broken: "b" });
    expect(countPickers(picks)).toBe(1);
    const state = defaultState();
    state.settings.mode = "preference";
    state.participants = [p("a"), p("b")];
    state.prizes = [{ id: prizeId, name: "Gift" }];
    state.picks = picks;
    expect(saveState(state)).toBe(true);
    const restored = loadState();
    expect(Object.entries(restored.picks)).toEqual([[prizeId, ["a"]]]);
    expect(
      candidatesFor(restored.participants, restored.settings.mode, restored.picks, prizeId),
    ).toEqual({ candidates: [p("a")], fellBack: false });
  });

  it("drops a non-array picks entry and non-string ids, and collapses duplicates", () => {
    put({ picks: { z1: ["a", "a", 7, null, "b"], z2: "nope", z3: ["c"] } });
    expect(loadState().picks).toEqual({ z1: ["a", "b"], z3: ["c"] });
  });

  it("treats a non-object picks payload as empty", () => {
    put({ picks: ["a", "b"] });
    expect(loadState().picks).toEqual({});
  });

  it("drops a session without a usable id", () => {
    put({ session: { adminToken: "t1" } });
    expect(loadState().session).toBeNull();
  });

  it("keeps a delete-only handle delete-only across a reload", () => {
    const session = { id: "s1", adminToken: "t1", closedAt: null, deleteOnly: true as const };
    put({ session });
    expect(loadState().session).toEqual(session);
  });

  it("adds a handle left by a failed delete without undoing what another tab stored", () => {
    const left = { id: "s1", adminToken: "t1", closedAt: null, deleteOnly: true as const };
    const other = { ...defaultState(), participants: [p("late")], picks: { z1: ["late"] } };
    saveState(other);
    saveLeftHandle(left);
    expect(loadState()).toEqual({ ...other, session: left });
  });

  it("keeps a left handle across a reload when another tab stored a session", () => {
    const left = { id: "s1", adminToken: "t1", closedAt: null, deleteOnly: true as const };
    const opened = { id: "s2", adminToken: "t2", closedAt: null };
    const other = { ...defaultState(), participants: [p("late")], session: opened };
    saveState(other);
    saveLeftHandle(left);
    expect(loadState()).toEqual(other);

    // That tab goes on saving, then deletes its own session: the left one is offered next.
    dropHandle(opened);
    saveState({ ...other, session: null });
    expect(loadState().session).toEqual(left);
    dropHandle(left);
    expect(loadState().session).toBeNull();
  });

  it("keeps every left handle, also with no stored roster", () => {
    const left = (id: string) => ({
      id,
      adminToken: `t-${id}`,
      closedAt: null,
      deleteOnly: true as const,
    });
    saveLeftHandle(left("s1"));
    saveLeftHandle(left("s2"));
    expect(loadState().session).toEqual(left("s1"));
    dropHandle(left("s1"));
    expect(loadState().session).toEqual(left("s2"));
    dropHandle(left("s2"));
    expect(nextLeftHandle()).toBeNull();
  });

  it("drops a left handle once it is deleted, and only that one", () => {
    const left = { id: "s1", adminToken: "t1", closedAt: null, deleteOnly: true as const };
    const stored = { ...defaultState(), participants: [p("late")], session: left };
    saveState(stored);
    dropHandle(left);
    expect(loadState()).toEqual({ ...stored, session: null });

    const opened = { id: "s2", adminToken: "t2", closedAt: null };
    saveState({ ...stored, session: opened });
    dropHandle(left);
    expect(loadState().session).toEqual(opened);
  });

  it("keeps a session with no closedAt (still open)", () => {
    put({ session: { id: "s1", adminToken: "t1" } });
    expect(loadState().session).toEqual({ id: "s1", adminToken: "t1", closedAt: null });
  });

  it("defaultState starts in all mode with no picks or session", () => {
    const s = defaultState();
    expect(s.settings.mode).toBe("all");
    expect(s.picks).toEqual({});
    expect(s.session).toBeNull();
  });
});

// Tab A was loaded before tab B opened its session; each tab saves the whole state it holds.
describe("two tabs — a session token stored by another tab", () => {
  const opened = { id: "s2", adminToken: "t2", closedAt: null };
  const own = { id: "s1", adminToken: "t1", closedAt: null };
  const round = (over: Partial<AppState> = {}): AppState => ({
    ...defaultState(),
    participants: [p("a")],
    prizes: [{ id: "z1", name: "gift", drawn: false, winnerId: undefined }],
    ...over,
  });
  const tokens = () => [...store.values()].join("\n");

  it("clears the waiting notice when another tab deletes its session", () => {
    saveState(round({ session: opened }));
    saveState(round({ picks: { z1: ["a"] } }));
    const tab = loadState();
    expect(displacedNotice(tab)).toContain("세션 초기화");
    forgetDeleted(opened);
    expect(displacedNotice(tab)).toBe("");
    expect(tab.picks).toEqual({ z1: ["a"] });
  });

  it("survives an ordinary edit, and stays usable after a reload", () => {
    const tabA = round();
    saveState(round({ session: opened }));
    tabA.participants.push(p("late"));
    saveState(tabA);
    expect(loadState()).toEqual({ ...tabA, session: opened });
    expect(hasDisplacedSession()).toBe(true);
    expect(nextLeftHandle()).toBeNull(); // not a leftover: tab B may still run it
  });

  it("survives a save of this tab's own session (open, close, pull)", () => {
    saveState(round({ session: opened }));
    saveState(round({ session: own }));
    expect(loadState().session).toEqual(own);
    dropHandle(own);
    expect(loadState().session).toEqual(opened);
  });

  it.each(["open", "closed", "displaced"])(
    "keeps the closed snapshot when a stale tab saves settings (%s)",
    (phase) => {
      const session = { ...opened, closedAt: "2026-09-16T00:00:00.000Z" };
      const picks = { z1: ["a"] };
      const participants = [p("a"), p("b")];
      saveState(round({ participants, session: phase === "closed" ? session : opened }));
      const stale = loadState();
      saveState(round({ participants, session, picks }));
      if (phase === "displaced") saveState(round({ session: own }));

      stale.settings.sound = false;
      expect(saveState(stale)).toBe(true);
      expect(stale.picks).toEqual({});
      expect(loadState()).toEqual({ ...stale, session, picks });

      // A later save without a session recovers the snapshot from its own key.
      saveState(round({ participants }));
      expect(loadState()).toMatchObject({ session, picks });
    },
  );

  it("keeps the closed status before the first successful pull", () => {
    saveState(round({ session: opened }));
    const stale = loadState();
    const closed = { ...opened, closedAt: "2026-09-16T00:00:00.000Z" };
    saveState(round({ session: closed }));
    saveState(stale);
    expect(loadState().session).toEqual(closed);
  });

  it("keeps the last stored version when two sessions displace each other", () => {
    const closed = { ...opened, closedAt: "2026-09-16T00:00:00.000Z" };
    saveState(round({ session: opened }));
    saveState(round({ session: own }));
    saveState(round({ session: closed }));
    saveState(round());
    dropHandle(own);
    expect(loadState().session).toEqual(closed);
  });

  it("survives a reset, which drops only the session it was confirmed for", () => {
    const tabA = round({ session: own });
    saveState(tabA);
    saveState(round({ session: opened }));
    dropHandle(own);
    resetSessionState(tabA);
    saveState(tabA);
    expect(tokens()).not.toContain("t1");
    expect(loadState().session).toEqual(opened);
  });

  it("survives a restore, but can then only be deleted: its picks match no one", () => {
    const tabA = round();
    saveState(round({ session: opened }));
    applyBackupData(tabA, {
      participants: [{ name: "B", cumulativeWins: 0 }],
      prizes: [{ name: "cup" }],
    });
    saveState(tabA);
    expect(loadState().session).toEqual({ ...opened, deleteOnly: true });
  });

  it.each([false, true])(
    "preserves the original handle across another roster's save (deleteOnly=%s)",
    (left) => {
      const session = left
        ? { ...opened, deleteOnly: true as const }
        : { ...opened, closedAt: "2026-09-16T00:00:00.000Z" };
      const picks: AppState["picks"] = left ? {} : { z1: ["a"] };
      saveState(round({ session, picks }));
      saveState(round({ participants: [p("b")] }));
      const tabB = loadState();
      expect(tabB.session).toEqual({ ...session, deleteOnly: true });
      const key = "club-draw:left:s2";
      const original = store.get(key);
      tabB.settings.mode = "preference";
      expect(saveState(tabB)).toBe(true);
      if (!left) expect(store.get(key)).toBe(original);
      saveState(round());
      expect(loadState()).toEqual(round({ session, picks }));
    },
  );

  it("survives the delete of this tab's own session", () => {
    const tabA = round({ session: own });
    saveState(tabA);
    saveState(round({ session: opened }));
    dropHandle(own);
    expect(JSON.parse(store.get(KEY)!).session).toEqual(opened);
    saveState({ ...tabA, session: null });
    expect(tokens()).not.toContain("t1");
    expect(loadState().session).toEqual(opened);
  });

  it("is erased by its own delete, wherever it is stored", () => {
    saveState(round({ session: opened }));
    saveState(round());
    saveState(round({ session: opened }));
    dropHandle(opened);
    expect(tokens()).not.toContain("t2");
  });

  it("survives saving and dropping a delete-only handle", () => {
    const left = { ...own, deleteOnly: true as const };
    saveState(round({ session: opened }));
    saveLeftHandle(left);
    dropHandle(left);
    expect(loadState()).toEqual(round({ session: opened }));
  });

  it("is not overwritten when there is no room to move it", () => {
    saveState(round({ session: opened }));
    const { setItem } = localStorage;
    localStorage.setItem = (k, v) => {
      if (k !== KEY) throw new Error("quota");
      setItem(k, v);
    };
    expect(saveState(round())).toBe(false);
    expect(loadState().session).toEqual(opened);
  });

  it("survives a save that did not see it (both answers arrive at once)", () => {
    saveState(round({ session: opened }));
    store.set(KEY, JSON.stringify(round({ session: own })));
    dropHandle(own);
    expect(loadState().session).toEqual(opened);
  });

  it("comes back with its own picks", () => {
    saveState(round({ session: opened, picks: { z1: ["a"] } }));
    saveState(round());
    expect(loadState()).toEqual(round({ session: opened, picks: { z1: ["a"] } }));
  });

  it("waits while the saved round has the picks of a deleted session", () => {
    const tabA = round({ picks: { z1: ["b"] } });
    saveState(round({ session: opened, picks: { z1: ["a"] } }));
    saveState(tabA);
    expect(loadState()).toEqual(tabA);
    expect(hasDisplacedSession()).toBe(true);
    resetSessionState(tabA);
    saveState(tabA);
    expect(loadState()).toMatchObject({ session: opened, picks: { z1: ["a"] } });
  });
});

// Both tabs show the same session; each holds its own copy of the handle in memory.
describe("two tabs — a session that the other tab deletes on the server", () => {
  const shared = { id: "s1", adminToken: "t1", closedAt: null };
  const tab = (): AppState => ({
    ...defaultState(),
    participants: [p("a")],
    prizes: [{ id: "z1", name: "gift", drawn: false, winnerId: undefined }],
    picks: { z1: ["a"] },
    session: { ...shared },
  });
  const tokens = () => [...store.values()].join("\n");

  it.each(["deleting", "notified", "saving first", "displaced", "later edit"])(
    "keeps the pulled offline snapshot on reload with a stale tab (%s)",
    async (phase) => {
      const stale = { ...tab(), picks: {} };
      const fresh = tab();
      fresh.session!.closedAt = "2026-12-26";
      saveState(fresh);
      if (phase === "displaced") saveState(defaultState());
      const deleting = phase === "deleting" || phase === "displaced" ? stale : fresh;
      const session = deleting.session!;
      await deleteRound(
        deleting,
        async () => Response.json({ deleted: true }),
        session,
        () => false,
      );
      forgetDeleted(session);
      saveState(deleting);
      if (phase === "notified" || phase === "later edit") dropDeletedSession(stale);
      if (phase === "later edit") saveState(defaultState());
      stale.settings.sound = false;
      saveState(stale);
      expect(stale.picks).toEqual({});
      expect(tokens()).not.toContain("t1");
      expect(loadState()).toMatchObject({
        picks: { z1: ["a"] },
        settings: { sound: false },
        session: null,
      });

      resetSessionState(stale);
      saveState(stale);
      expect(loadState().picks).toEqual({});
    },
  );

  it.each(["reset", "new session", "new offline session"])(
    "does not revive cached picks after another tab moves on (%s)",
    (phase) => {
      const stale = { ...tab(), picks: {} };
      const fresh = tab();
      fresh.session!.closedAt = "2026-12-26";
      saveState(fresh);
      forgetDeleted(shared);
      dropDeletedSession(stale);
      dropDeletedSession(fresh);
      saveState(fresh);
      if (phase === "reset") {
        resetSessionState(fresh);
      } else {
        fresh.session = { id: "s2", adminToken: "t2", closedAt: "2026-12-27" };
        fresh.picks = { z1: ["b"] };
      }
      saveState(fresh);
      if (phase === "new offline session") {
        forgetDeleted(fresh.session!);
        dropDeletedSession(fresh);
        saveState(fresh);
      }
      for (const sound of [false, true]) {
        stale.settings.sound = sound;
        saveState(stale);
        expect(loadState().picks).toEqual(fresh.picks);
        expect(loadState().session).toEqual(fresh.session);
      }
      expect(stale.picks).toEqual({});
    },
  );

  it.each(["between rounds", "while open"])(
    "keeps the next offline round after a stale settings save %s",
    (phase) => {
      const fresh = tab();
      fresh.participants.push(p("b"));
      fresh.picks = {};
      saveState(fresh);
      const stale = loadState();
      fresh.session!.closedAt = "2026-12-26";
      fresh.picks = { z1: ["a"] };
      saveState(fresh);
      forgetDeleted(shared);
      dropDeletedSession(fresh);
      dropDeletedSession(stale);
      saveState(fresh);

      resetSessionState(fresh);
      saveState(fresh);
      const saveSettings = () => {
        stale.settings.sound = false;
        expect(saveState(stale)).toBe(true);
        expect(loadState()).toMatchObject({ picks: {}, session: fresh.session });
      };
      if (phase === "between rounds") saveSettings();
      fresh.session = { id: "s2", adminToken: "t2", closedAt: null };
      saveState(fresh);
      if (phase === "while open") saveSettings();

      fresh.session.closedAt = "2026-12-27";
      fresh.picks = { z1: ["b"] };
      saveState(fresh);
      forgetDeleted(fresh.session);
      dropDeletedSession(fresh);
      saveState(fresh);
      expect(loadState().picks).toEqual({ z1: ["b"] });

      stale.settings.sound = true;
      expect(saveState(stale)).toBe(true);
      expect(stale.picks).toEqual({});
      expect(tokens()).not.toMatch(/t1|t2/);
      expect(loadState()).toMatchObject({ picks: { z1: ["b"] }, session: null });
    },
  );

  it("does not copy another deleted session's snapshot from the same roster", () => {
    const stale = { ...tab(), picks: {} };
    forgetDeleted(shared);
    const other = { id: "s2", adminToken: "t2", closedAt: "2026-12-26" };
    saveState({ ...tab(), session: other });
    forgetDeleted(other);
    dropDeletedSession(stale);
    saveState(stale);
    expect(loadState().picks).toEqual({});
  });

  it("is not stored again by a save, and the tab lets go of it but keeps its picks", () => {
    const tabB = tab();
    saveState(tab());
    forgetDeleted(shared);
    expect(tokens()).not.toContain("t1");

    tabB.settings.sound = false;
    expect(saveState(tabB)).toBe(true);
    expect(tokens()).not.toContain("t1");
    expect(loadState()).toEqual({ ...tabB, session: null });

    expect(dropDeletedSession(tabB)).toBe(true);
    expect(tabB.session).toBeNull();
    expect(tabB.picks).toEqual({ z1: ["a"] });
    expect(dropDeletedSession(tabB)).toBe(false);
  });

  it("is not stored again as a delete-only handle when this tab's own delete fails", () => {
    saveState(tab());
    forgetDeleted(shared);
    saveLeftHandle({ ...shared, deleteOnly: true });
    expect(tokens()).not.toContain("t1");
    expect(nextLeftHandle()).toBeNull();
  });

  it("is ignored in a copy that is stored anyway (a tab with the earlier version)", () => {
    forgetDeleted(shared);
    store.set(KEY, JSON.stringify(tab()));
    store.set("club-draw:left:s1", JSON.stringify(shared));
    expect(loadState().session).toBeNull();
    expect(hasDisplacedSession()).toBe(false);
  });

  it("does not take a session opened afterwards", () => {
    const next = { id: "s2", adminToken: "t2", closedAt: null };
    const tabB = { ...tab(), session: next };
    forgetDeleted(shared);
    saveState(tabB);
    expect(dropDeletedSession(tabB)).toBe(false);
    expect(loadState().session).toEqual(next);
  });

  it("stays with this tab when the other one only resets or restores", () => {
    const tabB = tab();
    saveState(tab());
    dropHandle(shared); // what a reset and a restore call
    expect(dropDeletedSession(tabB)).toBe(false);
    saveState(tabB);
    expect(loadState().session).toEqual(shared);
  });
});

describe("resetSessionState / applyBackupData — preference data", () => {
  const seeded = () => {
    const s = defaultState();
    s.settings.mode = "preference";
    s.participants = [p("a", { cumulativeWins: 2, excluded: true })];
    s.prizes = [{ id: "z1", name: "gift", drawn: true, winnerId: "a" }];
    s.records = [{ prize: "gift", winner: "a", winnerId: "a", at: "t" }];
    s.picks = { z1: ["a"] };
    s.session = { id: "s1", adminToken: "t1", closedAt: null };
    return s;
  };

  it("session reset clears picks and session but keeps roster, carry-over, and settings", () => {
    const s = seeded();
    resetSessionState(s);
    expect(s.picks).toEqual({});
    expect(s.session).toBeNull();
    expect(s.records).toEqual([]);
    expect(s.participants).toEqual([p("a", { cumulativeWins: 2, excluded: false })]);
    expect(s.prizes).toEqual([{ id: "z1", name: "gift", drawn: false, winnerId: undefined }]);
    expect(s.settings.mode).toBe("preference");
  });

  it("restore replaces roster/prizes with fresh ids and clears picks, session, and records", () => {
    const s = seeded();
    applyBackupData(s, {
      participants: [{ name: "B", cumulativeWins: 1 }],
      prizes: [{ name: "cup" }],
    });
    expect(s.picks).toEqual({});
    expect(s.session).toBeNull();
    expect(s.records).toEqual([]);
    expect(s.participants.map(({ name, cumulativeWins }) => ({ name, cumulativeWins }))).toEqual([
      { name: "B", cumulativeWins: 1 },
    ]);
    expect(s.participants[0]!.id).not.toBe("a");
    expect(s.participants[0]!.excluded).toBe(false);
    expect(s.prizes[0]!.drawn).toBeFalsy();
    expect(s.prizes[0]!.winnerId).toBeUndefined();
    expect(s.prizes.map((z) => z.name)).toEqual(["cup"]);
    expect(s.settings.mode).toBe("preference");
  });
});

// ── draw method (wheel / ladder) ─────────────────────────────────────────────

describe("loadState — draw method", () => {
  it("a payload without method loads as the wheel", () => {
    put({ settings: { spinMs: 5000, sound: true, mode: "all" } });
    expect(loadState().settings.method).toBe("wheel");
  });

  it("round-trips the ladder method", () => {
    put({ settings: { spinMs: 5000, sound: true, mode: "all", method: "ladder" } });
    expect(loadState().settings.method).toBe("ladder");
  });

  it("an unrecognized method degrades to the wheel", () => {
    put({ settings: { spinMs: 5000, sound: true, mode: "all", method: "plinko" } });
    expect(loadState().settings.method).toBe("wheel");
  });

  it("defaultState starts on the wheel", () => {
    expect(defaultState().settings.method).toBe("wheel");
  });
});

it("a setting change in an older tab preserves the latest draw and other settings", () => {
  const round = defaultState();
  round.participants = [p("a"), p("b")];
  round.prizes = [{ id: "z", name: "gift" }];
  saveState(round);
  const stale = loadState();

  round.settings.spinMs = 2000;
  recordWin(round, "a", "z", "2026-12-27T00:00:00.000Z");
  saveState(round);

  stale.settings.sound = false;
  expect(saveState(stale, "sound")).toBe(true);
  expect(loadState()).toEqual({ ...round, settings: { ...round.settings, sound: false } });
  expect(stale.records).toEqual([]);
});

it.each([null, "{bad", "null", "[]"])(
  "recovers the live round on a settings save without a usable entry (%s)",
  (raw) => {
    const live = defaultState();
    live.participants = [p("a")];
    live.prizes = [{ id: "z", name: "gift" }];
    recordWin(live, "a", "z", "2026-12-27T00:00:00.000Z");
    if (raw !== null) store.set(KEY, raw);

    live.settings.sound = false;
    expect(saveState(live, "sound")).toBe(true);
    expect(loadState()).toEqual(live);
  },
);

it.each(["none", "before", "after"])(
  "retries a failed draw only on the same stored round (other save: %s)",
  (otherSave) => {
    const live = defaultState();
    live.participants = [p("a"), p("b")];
    live.prizes = [{ id: "z", name: "gift" }];
    saveState(live);
    const other = loadState();
    recordWin(other, "b", "z", "2026-12-27T00:00:01.000Z");
    if (otherSave === "before") saveState(other);
    recordWin(live, "a", "z", "2026-12-27T00:00:00.000Z");
    const { setItem } = localStorage;
    localStorage.setItem = () => {
      throw new DOMException("Storage full", "QuotaExceededError");
    };
    expect(saveState(live)).toBe(false);
    localStorage.setItem = setItem;
    if (otherSave === "after") saveState(other);
    live.settings.sound = false;
    expect(saveState(live, "sound")).toBe(true);
    const expected = otherSave === "none" ? live : other;
    expect(loadState()).toEqual({ ...expected, settings: live.settings });
  },
);

it("falls back after reset clears the snapshot for an inherited prize key", () => {
  const state = defaultState();
  state.settings.mode = "preference";
  state.participants = [p("a"), p("b")];
  state.prizes = [{ id: "__proto__", name: "gift" }];
  state.picks = { ["__proto__"]: ["a"] };
  resetSessionState(state);
  expect(candidatesFor(state.participants, state.settings.mode, state.picks, "__proto__")).toEqual({
    candidates: state.participants,
    fellBack: true,
  });
});

describe("recordWin", () => {
  const AT = "2026-09-22T00:00:00.000Z";

  it("excludes the winner, marks the prize, appends a record — carry-over untouched", () => {
    const s = defaultState();
    s.participants = [p("a", { cumulativeWins: 2 }), p("b")];
    s.prizes = [
      { id: "z1", name: "gift" },
      { id: "z2", name: "book" },
    ];
    expect(recordWin(s, "a", "z1", AT)).toBe(true);
    expect(s.participants[0]).toMatchObject({ excluded: true, cumulativeWins: 2 });
    expect(s.participants[1]!.excluded).toBe(false);
    expect(s.prizes[0]).toMatchObject({ drawn: true, winnerId: "a" });
    expect(s.records).toEqual([{ prize: "gift", winner: "a", winnerId: "a", at: AT }]);

    expect(recordWin(s, "b", "z2", AT)).toBe(true);
    expect(s.records.map((r) => [r.prize, r.winner])).toEqual([
      ["gift", "a"],
      ["book", "b"],
    ]);
  });

  it("unknown winner or prize changes nothing", () => {
    const s = defaultState();
    s.participants = [p("a")];
    s.prizes = [{ id: "z1", name: "gift" }];
    expect(recordWin(s, "ghost", "z1", AT)).toBe(false);
    expect(recordWin(s, "a", "nope", AT)).toBe(false);
    expect(s.participants[0]!.excluded).toBe(false);
    expect(s.prizes[0]!.drawn).toBeUndefined();
    expect(s.records).toEqual([]);
  });
});

it("retries a failed restore after this tab drops its own session handle", () => {
  const live = defaultState();
  live.participants = [p("a")];
  const session = { id: "s", adminToken: "t", closedAt: null };
  live.session = session;
  saveState(live);
  applyBackupData(live, { participants: [{ name: "Restored", cumulativeWins: 2 }], prizes: [] });
  dropHandle(session, live);
  const { setItem } = localStorage;
  localStorage.setItem = () => {
    throw new Error("quota");
  };
  expect(saveState(live)).toBe(false);
  localStorage.setItem = setItem;
  live.settings.sound = false;
  expect(saveState(live, "sound")).toBe(true);
  expect(loadState()).toEqual(live);
});
