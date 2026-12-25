import { describe, expect, it } from "vitest";
import {
  buildRun,
  fillSlots,
  isDone,
  isLocked,
  isPlaced,
  type LadderRun,
  lockRun,
  pendingCols,
  playerAt,
  prizeAt,
  regenerateRungs,
  revealAt,
  setSlot,
  syncRun,
  togglePick,
  toggleRunRung,
  waitingPlayers,
} from "../src/ladder-run.js";
import { createLadderScene } from "../src/ladder-view.js";
import type { Participant, Prize, RandomSource } from "../src/types.js";

/** Every draw is 0: rungs land wherever legal, and Fisher–Yates rotates left by one. */
const zeroRng: RandomSource = {
  getRandomValues: (a) => {
    a[0] = 0;
    return a;
  },
};

const people = (...names: string[]): Participant[] =>
  names.map((name) => ({ id: name.toLowerCase(), name, cumulativeWins: 0 }));
const prizeList = (...ids: string[]): Prize[] => ids.map((id) => ({ id, name: `prize ${id}` }));

const build = (players: Participant[], prizes: Prize[]): LadderRun => {
  const run = buildRun(players, prizes, "normal", zeroRng);
  if (!run) throw new Error("expected a run");
  return run;
};

/** Seat `id` on `col` the way the operator does: pick the chip, then press the slot. */
function place(run: LadderRun, col: number, id: string): boolean {
  togglePick(run, id);
  return setSlot(run, col);
}

/** Remove every generated rung, then add `rungs`, through the public transition. */
function setRungs(run: LadderRun, rungs: [row: number, col: number][]) {
  for (const r of [...run.ladder.rungs]) toggleRunRung(run, r);
  for (const [row, col] of rungs) expect(toggleRunRung(run, { row, col })).toBe(true);
}

/**
 * 4 players a–d placed in order, prizes x and y, staircase rungs down-right:
 * paths 0→3, 1→0, 2→1, 3→2. The zero-rng shuffle turns [x, y, 꽝, 꽝] into
 * [y, 꽝, 꽝, x], so a wins x, b wins y, c and d draw a 꽝.
 */
function lockedRun(): LadderRun {
  const run = build(people("A", "B", "C", "D"), prizeList("x", "y"));
  setRungs(run, [
    [0, 0],
    [1, 1],
    [2, 2],
  ]);
  for (const [col, id] of ["a", "b", "c", "d"].entries()) place(run, col, id);
  expect(lockRun(run, zeroRng)).toBe(true);
  return run;
}

describe("buildRun", () => {
  it("takes the remaining players and the leading undrawn prizes, one per player at most", () => {
    const [a, b, c] = people("A", "B", "C");
    const [w, x, y, z] = prizeList("w", "x", "y", "z");
    const run = build([a!, { ...b!, excluded: true }, c!], [{ ...w!, drawn: true }, x!, y!, z!]);
    expect(run.players.map((p) => p.id)).toEqual(["a", "c"]);
    expect(run.prizes.map((p) => p.id)).toEqual(["x", "y"]);
    expect(run.placement).toEqual([null, null]);
    expect(isLocked(run)).toBe(false);
  });

  it("is null with no players, no prizes, or more than 30 players", () => {
    const many = (n: number) => people(...Array.from({ length: n }, (_, i) => `P${i}`));
    expect(buildRun([], prizeList("x"), "normal")).toBeNull();
    expect(buildRun(people("A"), [], "normal")).toBeNull();
    expect(buildRun(many(31), prizeList("x"), "normal")).toBeNull();
    expect(buildRun(many(30), prizeList("x"), "normal")).not.toBeNull();
  });
});

describe("syncRun", () => {
  const players = people("A", "B");
  const prizes = prizeList("x");

  it("keeps an open run while its players and prizes are unchanged", () => {
    const run = build(players, prizes);
    expect(syncRun(run, [...players], [...prizes], "normal")).toBe(run);
  });

  it("rebuilds an open run when a player or a pending prize changes", () => {
    const run = build(players, prizes);
    expect(syncRun(run, people("A", "B", "C"), prizes, "normal")).not.toBe(run);
    expect(syncRun(run, players, prizeList("y"), "normal")).not.toBe(run);
    expect(syncRun(run, players, [], "normal")).toBeNull();
  });

  it("keeps a locked run whatever the roster says", () => {
    const run = lockedRun();
    expect(syncRun(run, [], [], "normal")).toBe(run);
  });
});

describe("open phase", () => {
  it("setSlot places, moves and clears; clearing an empty slot reports no change", () => {
    const run = build(people("A", "B"), prizeList("x"));
    expect(place(run, 0, "a")).toBe(true);
    expect(place(run, 1, "a")).toBe(true);
    expect(run.placement).toEqual([null, "a"]);
    expect(waitingPlayers(run).map((p) => p.id)).toEqual(["b"]);
    expect([playerAt(run, 0)?.id, playerAt(run, 1)?.id]).toEqual([undefined, "a"]);
    expect(setSlot(run, 0)).toBe(false);
    expect(setSlot(run, 1)).toBe(true);
    expect(run.placement).toEqual([null, null]);
  });

  it("the pick toggles, moves to another player and is used up by a placement", () => {
    const run = build(people("A", "B"), prizeList("x"));
    togglePick(run, "a");
    togglePick(run, "a");
    expect(run.picked).toBeNull();
    togglePick(run, "a");
    togglePick(run, "b");
    expect(run.picked).toBe("b");
    setSlot(run, 0);
    expect(run.placement).toEqual(["b", null]);
    expect(run.picked).toBeNull();
  });

  it("the pick survives new rungs, but not a random fill or a rebuilt run", () => {
    const run = build(people("A", "B"), prizeList("x"));
    togglePick(run, "a");
    regenerateRungs(run, "high");
    toggleRunRung(run, run.ladder.rungs[0]!);
    expect(syncRun(run, people("A", "B"), prizeList("x"), "normal")?.picked).toBe("a");
    expect(syncRun(run, people("A", "B", "C"), prizeList("x"), "normal")?.picked).toBeNull();
    fillSlots(run);
    expect(run.picked).toBeNull();
  });

  it("fillSlots seats everyone and keeps who was already placed", () => {
    const run = build(people("A", "B", "C"), prizeList("x"));
    place(run, 1, "a");
    expect(fillSlots(run, zeroRng)).toBe(true);
    expect(run.placement).toEqual(["c", "a", "b"]);
    expect(isPlaced(run)).toBe(true);
  });

  it("a legal toggle marks the rungs edited; an illegal one changes nothing", () => {
    const run = build(people("A", "B", "C"), prizeList("x"));
    setRungs(run, [[0, 0]]);
    expect(run.edited).toBe(true);
    const before = run.ladder;
    expect(toggleRunRung(run, { row: 0, col: 1 })).toBe(false);
    expect(run.ladder).toBe(before);
  });

  it("regenerating clears the edited mark and keeps the placement", () => {
    const run = build(people("A", "B"), prizeList("x"));
    place(run, 0, "b");
    setRungs(run, []);
    expect(run.ladder.rungs).toEqual([]);
    expect(regenerateRungs(run, "normal", zeroRng)).toBe(true);
    expect(run.ladder.rungs.length).toBeGreaterThan(0);
    expect(run.edited).toBe(false);
    expect(run.placement).toEqual(["b", null]);
  });

  it("does not lock while a top slot is empty", () => {
    const run = build(people("A", "B"), prizeList("x"));
    place(run, 0, "a");
    expect(lockRun(run)).toBe(false);
    expect(run.slots).toBeNull();
  });

  it("has no result to show or reveal before lock", () => {
    const run = build(people("A"), prizeList("x"));
    expect(prizeAt(run, 0)).toBeNull();
    expect(revealAt(run, 0)).toBeNull();
    expect(run.revealed).toEqual([false]);
  });
});

describe("lock — the one draw", () => {
  it("absolute outcome: the prize is the one in the slot the traced path ends on", () => {
    const run = lockedRun();
    expect(run.slots).toEqual(["y", null, null, "x"]);
    expect(run.traces!.map((t) => t.endCol)).toEqual([3, 0, 1, 2]);
    expect([0, 1, 2, 3].map((c) => prizeAt(run, c)?.id ?? null)).toEqual(["x", "y", null, null]);
  });

  it("refuses every edit and a second draw afterwards", () => {
    const run = lockedRun();
    const before = { ...run };
    expect(setSlot(run, 0)).toBe(false);
    expect(togglePick(run, "b")).toBe(false);
    expect(fillSlots(run)).toBe(false);
    expect(toggleRunRung(run, { row: 5, col: 0 })).toBe(false);
    expect(regenerateRungs(run, "high")).toBe(false);
    expect(lockRun(run)).toBe(false);
    for (const k of Object.keys(before) as (keyof LadderRun)[]) expect(run[k]).toBe(before[k]);
  });
});

describe("reveal", () => {
  it("uncovers one column at a time and is done after the last", () => {
    const run = lockedRun();
    expect(pendingCols(run)).toEqual([0, 1, 2, 3]);
    expect(revealAt(run, 1)?.id).toBe("y");
    expect(revealAt(run, 2)).toBeNull();
    expect(run.revealed).toEqual([false, true, true, false]);
    expect(pendingCols(run)).toEqual([0, 3]);
    expect(isDone(run)).toBe(false);
    revealAt(run, 0);
    revealAt(run, 3);
    expect(isDone(run)).toBe(true);
  });
});

describe("every transition reaches the renderer past its cached base", () => {
  const roster: Participant[] = [];
  const goesStale = (run: LadderRun, step: () => void) => {
    const scene = createLadderScene();
    const frame = () => scene(run, roster, { anim: null, cursor: null });
    const before = frame();
    step();
    return frame().top !== before.top;
  };

  it("place, fill, toggle, regenerate, lock, reveal", () => {
    const run = build(people("A", "B", "C"), prizeList("x"));
    expect(goesStale(run, () => place(run, 0, "a"))).toBe(true);
    expect(goesStale(run, () => fillSlots(run))).toBe(true);
    expect(goesStale(run, () => toggleRunRung(run, run.ladder.rungs[0]!))).toBe(true);
    expect(goesStale(run, () => regenerateRungs(run, "low"))).toBe(true);
    expect(goesStale(run, () => lockRun(run))).toBe(true);
    expect(goesStale(run, () => revealAt(run, 0))).toBe(true);
  });

  // Enforced by `tsc` (`bun run build`, in CI), like the array case in ladder-view.test.ts.
  it("callers cannot assign a run field — only the transitions can", () => {
    const run = { ...build(people("A"), prizeList("x")) } as LadderRun;
    // @ts-expect-error slots is read-only: a caller must go through lockRun
    run.slots = ["x"];
  });
});
