// One ladder draw (사다리 한 판) from build to last reveal. Pure — no DOM, no canvas,
// no app state: same layer as ladder.ts, whose rules it sequences.
//
//   open ──lockRun──▶ locked ──revealAt × N──▶ done
//
// Open: placement and rungs may change, the bottom is empty. `lockRun` freezes both
// and draws the bottom slots once; that shuffle is the draw (see ladder.ts). Locked:
// only reveals. The phase is checked here, not by callers, so no edit can reach a
// ladder whose result is already decided.

import { candidatesFrom } from "./draw.js";
import {
  clearAt,
  fillRandom,
  generateRungs,
  LADDER_MAX_COLS,
  LADDER_ROWS,
  type Ladder,
  type LadderDensity,
  type Placement,
  placeAt,
  type Rung,
  shuffleSlots,
  type Trace,
  toggleRung,
  traceLadder,
} from "./ladder.js";
import type { Participant, Prize, RandomSource } from "./types.js";

/**
 * What a frame of the ladder is drawn from. Arrays are readonly so a change must
 * replace the array, never edit it in place — that is what lets the renderer tell a
 * stale cached base by `===` alone. Nested values (the
 * ladder, traces, players, prizes) are immutable by the same rule:
 * `toggleRung`/`generateRungs`/`traceLadder` return new objects, and a roster change
 * rebuilds an open run.
 */
export interface LadderRunState {
  ladder: Readonly<Ladder>;
  /** Roster order, one per column. */
  players: readonly Participant[];
  /** The leading min(M, N) undrawn prizes. */
  prizes: readonly Prize[];
  /** Top column → player id; full and frozen once locked. */
  placement: Placement;
  /** Bottom column → prize id (null = 꽝). Null until lock — this is the draw. */
  slots: readonly (string | null)[] | null;
  /** Start column → path, computed once at lock. */
  traces: readonly Trace[] | null;
  /** Per start column: result shown and applied? */
  revealed: readonly boolean[];
}

interface MutableRun extends LadderRunState {
  picked: string | null;
  edited: boolean;
  signature: string;
}

/**
 * A run as callers see it: fields are read-only, so the transitions below are the
 * only way to change one. They update the run in place — its identity is what tells
 * an in-flight reveal that the run it is playing was replaced.
 */
export type LadderRun = Readonly<
  LadderRunState & {
    /** The waiting player the next {@link setSlot} seats; null when none is picked. */
    picked: string | null;
    /** Rungs hand-edited since the last generation; regenerating would lose them. */
    edited: boolean;
    /** Inputs the run was built from; an open run is rebuilt when they change. */
    signature: string;
  }
>;

/** Who can ride the next ladder and for what: remaining players, leading undrawn prizes. */
export function ladderInputs(
  participants: readonly Participant[],
  prizes: readonly Prize[],
): { players: Participant[]; prizes: Prize[] } {
  const players = candidatesFrom(participants);
  return { players, prizes: prizes.filter((z) => !z.drawn).slice(0, players.length) };
}

const signatureOf = (players: readonly Participant[], prizes: readonly Prize[]): string =>
  `${players.map((p) => `${p.id}:${p.name}`).join(",")}|${prizes
    .map((z) => `${z.id}:${z.name}`)
    .join(",")}`;

/** A fresh open run, or null when nobody or nothing is left, or too many players. */
export function buildRun(
  participants: readonly Participant[],
  allPrizes: readonly Prize[],
  density: LadderDensity,
  rng?: RandomSource,
): LadderRun | null {
  const { players, prizes } = ladderInputs(participants, allPrizes);
  if (players.length === 0 || prizes.length === 0 || players.length > LADDER_MAX_COLS) return null;
  return {
    ladder: generateRungs(players.length, LADDER_ROWS, density, rng),
    players,
    placement: players.map(() => null),
    prizes,
    slots: null,
    traces: null,
    picked: null,
    edited: false,
    revealed: players.map(() => false),
    signature: signatureOf(players, prizes),
  };
}

/**
 * The run to show for the current roster and prizes. A locked or finished run is
 * returned as is (a finished one stays up until the operator asks for a new ladder);
 * an open one is rebuilt when the players or pending prizes changed.
 */
export function syncRun(
  run: LadderRun | null,
  participants: readonly Participant[],
  allPrizes: readonly Prize[],
  density: LadderDensity,
  rng?: RandomSource,
): LadderRun | null {
  if (run) {
    if (isLocked(run)) return run;
    const { players, prizes } = ladderInputs(participants, allPrizes);
    if (run.signature === signatureOf(players, prizes)) return run;
  }
  return buildRun(participants, allPrizes, density, rng);
}

/** Placement and rungs are final and the bottom is drawn. Stays true once done. */
export const isLocked = (run: LadderRunState): boolean => run.slots !== null;

/** Every top slot is taken, so the run may lock. */
export const isPlaced = (run: LadderRun): boolean => run.placement.every((id) => id !== null);

/** Every path is out. */
export const isDone = (run: LadderRun): boolean => isLocked(run) && run.revealed.every(Boolean);

/** Players not on a top slot yet, in roster order. */
export const waitingPlayers = (run: LadderRun): Participant[] =>
  run.players.filter((p) => !run.placement.includes(p.id));

/** The player on top slot `col`, or undefined while it is empty. */
export const playerAt = (run: LadderRunState, col: number): Participant | undefined =>
  run.players.find((p) => p.id === run.placement[col]);

/** Start columns still to be revealed, left to right. */
export const pendingCols = (run: LadderRun): number[] =>
  run.placement.map((_, c) => c).filter((c) => !run.revealed[c]);

/** Pick a waiting player for the next {@link setSlot}, or drop the pick when it is theirs. */
export function togglePick(run: LadderRun, playerId: string): boolean {
  if (isLocked(run)) return false;
  const r: MutableRun = run;
  r.picked = run.picked === playerId ? null : playerId;
  return true;
}

/**
 * Seat the picked player on top slot `col`, which uses the pick up; with no pick, empty the
 * slot. False when nothing changed.
 */
export function setSlot(run: LadderRun, col: number): boolean {
  if (isLocked(run)) return false;
  const { picked } = run;
  if (picked === null && run.placement[col] === null) return false;
  const r: MutableRun = run;
  r.placement = picked === null ? clearAt(run.placement, col) : placeAt(run.placement, col, picked);
  r.picked = null;
  return true;
}

/** Shuffle the waiting players, a picked one too, into the empty top slots. False once locked. */
export function fillSlots(run: LadderRun, rng?: RandomSource): boolean {
  if (isLocked(run)) return false;
  const r: MutableRun = run;
  r.placement = fillRandom(
    run.placement,
    run.players.map((p) => p.id),
    rng,
  );
  r.picked = null;
  return true;
}

/** Add or remove the rung at `at`. False when the add is illegal or the run is locked. */
export function toggleRunRung(run: LadderRun, at: Rung): boolean {
  if (isLocked(run)) return false;
  const next = toggleRung(run.ladder, at);
  if (next === run.ladder) return false;
  const r: MutableRun = run;
  r.ladder = next;
  r.edited = true;
  return true;
}

/** Fresh random rungs, placement and pick kept. False once locked. */
export function regenerateRungs(
  run: LadderRun,
  density: LadderDensity,
  rng?: RandomSource,
): boolean {
  if (isLocked(run)) return false;
  const r: MutableRun = run;
  r.ladder = generateRungs(run.players.length, LADDER_ROWS, density, rng);
  r.edited = false;
  return true;
}

/**
 * Freeze placement and rungs, then draw the bottom slots — the only random step that
 * decides. False (and no draw) while a top slot is empty or when already locked.
 */
export function lockRun(run: LadderRun, rng?: RandomSource): boolean {
  if (isLocked(run) || !isPlaced(run)) return false;
  const r: MutableRun = run;
  r.slots = shuffleSlots(
    run.prizes.map((z) => z.id),
    run.players.length,
    rng,
  );
  r.traces = run.players.map((_, c) => traceLadder(run.ladder, c));
  return true;
}

/**
 * The prize the path from top column `col` ends on, or null for a 꽝 (and before
 * lock, when nothing is drawn). The animated path is the same trace, so the slot it
 * stops on is always this one.
 */
export function prizeAt(run: LadderRun, col: number): Prize | null {
  const end = run.traces?.[col]?.endCol;
  const id = end === undefined ? null : run.slots?.[end];
  return run.prizes.find((z) => z.id === id) ?? null;
}

/** Uncover the result of top column `col`; returns its prize, null for a 꽝. */
export function revealAt(run: LadderRun, col: number): Prize | null {
  if (!isLocked(run)) return null;
  const r: MutableRun = run;
  r.revealed = run.revealed.map((shown, c) => shown || c === col);
  return prizeAt(run, col);
}
