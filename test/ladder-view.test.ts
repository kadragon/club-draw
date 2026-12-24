import { describe, expect, it } from "vitest";
import type { LadderRunState } from "../src/ladder-run.js";
import {
  createLadderScene,
  type LadderOverlay,
  labelRotates,
  ladderLayout,
  moveRungCursor,
  polylinePrefix,
  rungAt,
} from "../src/ladder-view.js";
import type { Participant } from "../src/types.js";

describe("ladderLayout — lane geometry shared by canvas and slot buttons", () => {
  it("wide lanes: horizontal labels in a fixed 52px band", () => {
    expect(ladderLayout(640, 480, 5)).toEqual({ spacing: 128, vertical: false, band: 52 });
  });

  it("lanes under 64px turn vertical with a band of 24% height, capped at 130", () => {
    expect(ladderLayout(1200, 400, 30)).toEqual({ spacing: 40, vertical: true, band: 96 });
    expect(ladderLayout(1200, 800, 30)).toEqual({ spacing: 40, vertical: true, band: 130 });
  });

  it("zero columns does not divide by zero", () => {
    expect(ladderLayout(640, 480, 0).spacing).toBe(640);
  });
});

describe("labelRotates — vertical threshold matches the ellipsis width (boxW - 10)", () => {
  it("text in (boxW-10, boxW-6] would be cut to '…' upright, so it turns sideways", () => {
    expect(labelRotates(32, 40, true)).toBe(true);
    expect(labelRotates(34, 40, true)).toBe(true);
  });

  it("text that fits boxW-10 stays upright", () => {
    expect(labelRotates(30, 40, true)).toBe(false);
  });

  it("wide lanes never rotate", () => {
    expect(labelRotates(500, 40, false)).toBe(false);
  });
});

// 640×480, 5 posts, 11 rows: spacing 128 (posts at x = 64, 192, 320, 448, 576),
// band 52 → rails y0 = 60 .. y1 = 420, row step 360 / 12 = 30 (row r at y = 90 + 30r).
describe("rungAt — canvas CSS px → (row, gap) hit-test", () => {
  const at = (x: number, y: number) => rungAt(x, y, 640, 480, 5, 11);

  it("maps a point to the gap right of the post on its left and the nearest row", () => {
    expect(at(256, 90)).toEqual({ row: 0, col: 1 });
    expect(at(100, 390)).toEqual({ row: 10, col: 0 });
    expect(at(500, 210)).toEqual({ row: 4, col: 3 });
  });

  it("rounds to the nearest row line", () => {
    expect(at(256, 104)).toEqual({ row: 0, col: 1 });
    expect(at(256, 106)).toEqual({ row: 1, col: 1 });
  });

  it("misses outside the gaps: left of the first post, right of the last", () => {
    expect(at(50, 90)).toBeNull();
    expect(at(600, 90)).toBeNull();
  });

  it("misses the label bands above the top row and below the bottom row", () => {
    expect(at(256, 74)).toBeNull();
    expect(at(256, 406)).toBeNull();
  });

  it("a one-post ladder has no gaps", () => {
    expect(rungAt(320, 90, 640, 480, 1, 11)).toBeNull();
  });
});

describe("polylinePrefix — the drawn part of an animating path", () => {
  // Down 10, then right 10: total length 20.
  const pts = [
    { x: 0, y: 0 },
    { x: 0, y: 10 },
    { x: 10, y: 10 },
  ];

  it("cuts at the fraction of total length, interpolating inside a segment", () => {
    expect(polylinePrefix(pts, 0.25)).toEqual([
      { x: 0, y: 0 },
      { x: 0, y: 5 },
    ]);
    expect(polylinePrefix(pts, 0.75)).toEqual([
      { x: 0, y: 0 },
      { x: 0, y: 10 },
      { x: 5, y: 10 },
    ]);
  });

  it("t = 0 is the start point, t ≥ 1 the whole path", () => {
    expect(polylinePrefix(pts, 0)).toEqual([{ x: 0, y: 0 }]);
    expect(polylinePrefix(pts, 1)).toEqual(pts);
    expect(polylinePrefix(pts, 2)).toEqual(pts);
  });
});

describe("moveRungCursor — keyboard rung cursor, clamped to the grid", () => {
  // 5 posts → gaps 0..3; 12 rows → rows 0..11.
  const move = (row: number, col: number, dRow: number, dCol: number) =>
    moveRungCursor({ row, col }, dRow, dCol, 5, 12);

  it("steps one row or one gap", () => {
    expect(move(3, 1, 1, 0)).toEqual({ row: 4, col: 1 });
    expect(move(3, 1, -1, 0)).toEqual({ row: 2, col: 1 });
    expect(move(3, 1, 0, 1)).toEqual({ row: 3, col: 2 });
    expect(move(3, 1, 0, -1)).toEqual({ row: 3, col: 0 });
  });

  it("stops at every edge instead of wrapping", () => {
    expect(move(0, 0, -1, 0)).toEqual({ row: 0, col: 0 });
    expect(move(0, 0, 0, -1)).toEqual({ row: 0, col: 0 });
    expect(move(11, 3, 1, 0)).toEqual({ row: 11, col: 3 });
    expect(move(11, 3, 0, 1)).toEqual({ row: 11, col: 3 });
  });

  it("pulls a stale out-of-grid cursor back inside (ladder shrank)", () => {
    expect(moveRungCursor({ row: 20, col: 9 }, 0, 0, 3, 12)).toEqual({ row: 11, col: 1 });
  });
});

describe("createLadderScene — what each frame of a run shows", () => {
  const person = (id: string): Participant => ({ id, name: id.toUpperCase(), cumulativeWins: 0 });
  // Roster position is the color, so a = 0, b = 1, z = 2 (not riding), c = 3.
  const roster = ["a", "b", "z", "c"].map(person);
  const pathOf = (from: number, to: number) => [
    { col: from, y: 0 },
    { col: to, y: 13 },
  ];
  // Hand-made: columns end 0→2, 1→0, 2→1 and the bottom is [꽝, y, x], so b on column 0
  // wins x, a on column 1 draws a 꽝, c on column 2 wins y.
  const locked = (): LadderRunState => ({
    ladder: { cols: 3, rows: 12, rungs: [] },
    players: ["a", "b", "c"].map(person),
    prizes: [
      { id: "x", name: "Prize X" },
      { id: "y", name: "Prize Y" },
    ],
    placement: ["b", "a", "c"],
    slots: [null, "y", "x"],
    traces: [
      { endCol: 2, path: pathOf(0, 2) },
      { endCol: 0, path: pathOf(1, 0) },
      { endCol: 1, path: pathOf(2, 1) },
    ],
    revealed: [false, false, false],
  });
  const open = (): LadderRunState => ({
    ...locked(),
    placement: ["b", null, null],
    slots: null,
    traces: null,
  });
  const still: LadderOverlay = { anim: null, cursor: null };
  const show = (run: LadderRunState, overlay: Partial<LadderOverlay> = {}) =>
    createLadderScene()(run, roster, { ...still, ...overlay });

  it("open run: seated players in their roster color, everything below covered", () => {
    const m = show(open());
    expect(m.top).toEqual([{ name: "B", color: 1 }, null, null]);
    expect(m.bottom).toEqual([0, 1, 2].map(() => ({ covered: true, prize: null })));
    expect(m.paths).toEqual([]);
    expect(m.cursor).toBeNull();
  });

  it("a reveal uncovers the slot its path ends on, not the one below its start", () => {
    const m = show({ ...locked(), revealed: [true, false, false] });
    expect(m.bottom.map((b) => b.covered)).toEqual([true, true, false]);
    expect(m.bottom[2]).toEqual({ covered: false, prize: "Prize X" });
    expect(m.paths).toEqual([{ points: pathOf(0, 2), color: 1, progress: 1 }]);
  });

  it("a revealed 꽝 has no prize name", () => {
    const m = show({ ...locked(), revealed: [false, true, false] });
    expect(m.bottom[0]).toEqual({ covered: false, prize: null });
  });

  it("a player no longer on the roster falls back to the first color", () => {
    const m = createLadderScene()(locked(), [], still);
    expect(m.top.map((t) => t?.color)).toEqual([0, 0, 0]);
  });

  it("the path in flight comes after the revealed ones and uncovers nothing yet", () => {
    const run = { ...locked(), revealed: [true, false, false] };
    const m = show(run, { anim: { col: 2, t: 0.25 } });
    expect(m.paths).toEqual([
      { points: pathOf(0, 2), color: 1, progress: 1 },
      { points: pathOf(2, 1), color: 3, progress: 0.25 },
    ]);
    expect(m.bottom[1]!.covered).toBe(true);
  });

  it("nothing is in flight at t = 0, or on a column without a path", () => {
    expect(show(locked(), { anim: { col: 2, t: 0 } }).paths).toEqual([]);
    expect(show(locked(), { anim: { col: 7, t: 0.5 } }).paths).toEqual([]);
    expect(show(open(), { anim: { col: 0, t: 0.5 } }).paths).toEqual([]);
  });

  it("the cursor is clamped to the grid (stale cursor after the ladder shrank)", () => {
    expect(show(open(), { cursor: { row: 3, col: 1 } }).cursor).toEqual({ row: 3, col: 1 });
    expect(show(open(), { cursor: { row: 20, col: 9 } }).cursor).toEqual({ row: 11, col: 1 });
  });

  it("no cursor once locked, or with a single post", () => {
    expect(show(locked(), { cursor: { row: 3, col: 1 } }).cursor).toBeNull();
    const solo = { ...open(), ladder: { cols: 1, rows: 12, rungs: [] } };
    expect(show(solo, { cursor: { row: 0, col: 0 } }).cursor).toBeNull();
  });

  it("frames of an unchanged run share the base, whatever the overlay", () => {
    const scene = createLadderScene();
    const run = locked();
    const first = scene(run, roster, still);
    const next = scene(run, roster, { anim: { col: 1, t: 0.5 }, cursor: null });
    expect(next.top).toBe(first.top);
    expect(next.bottom).toBe(first.bottom);
    expect(first.paths).toEqual([]);
  });

  it("a replaced run field or roster rebuilds the base, even with equal contents", () => {
    const run = locked();
    const rebuilt = (after: LadderRunState, people: readonly Participant[] = roster) => {
      const scene = createLadderScene();
      return scene(run, roster, still).top !== scene(after, people, still).top;
    };
    expect(rebuilt({ ...run })).toBe(false);
    for (const k of ["players", "prizes", "placement", "slots", "traces", "revealed"] as const) {
      expect(rebuilt({ ...run, [k]: [...run[k]!] }), k).toBe(true);
    }
    expect(rebuilt({ ...run, ladder: { ...run.ladder } })).toBe(true);
    expect(rebuilt(run, [...roster])).toBe(true);
  });

  // Enforced by `tsc` (`bun run build`, in CI), not by vitest: once a field stops
  // being readonly, its expect-error directive goes unused and the typecheck fails.
  it("in-place edits do not typecheck — replace the array instead", () => {
    const r = locked();
    // @ts-expect-error revealed is readonly: an in-place reveal would slip past `===`
    r.revealed[0] = true;
    // @ts-expect-error placement is readonly
    r.placement[0] = null;
  });
});
