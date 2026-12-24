// Operator session steps applied to the app state: request, then apply. Every step
// awaits the network, and the operator can reset, restore or start a draw meanwhile,
// so each one re-checks what it is about to write to. That rule lives here, not in the
// callers. No DOM: the caller persists, renders and words the outcome.

import {
  closeSession,
  countPickers,
  deleteSession,
  type FetchLike,
  openSession,
  pullSnapshot,
  type SessionPayload,
} from "./session.js";
import type { AppState } from "./state.js";
import type { SessionRef } from "./types.js";

/**
 * Open a session for `payload` and make it the current one. `"roster-replaced"` when a
 * backup restore re-issued every participant id meanwhile: the server roster would match
 * nothing locally and every prize would silently fall back, so nothing is applied and
 * the orphan session is deleted.
 */
export async function openRound(
  state: AppState,
  fetchFn: FetchLike,
  payload: SessionPayload,
): Promise<"opened" | "roster-replaced"> {
  const { sessionId, adminToken } = await openSession(fetchFn, payload);
  const known = new Set(state.participants.map((p) => p.id));
  if (!payload.participants.some((p) => known.has(p.id))) {
    // The token is dropped here, so this is the last chance to remove the orphan.
    try {
      await deleteSession(fetchFn, sessionId, adminToken);
    } catch (err) {
      console.warn("orphan session delete failed:", err);
    }
    return "roster-replaced";
  }
  // Picks from any earlier round belong to that round's session, not this one.
  state.session = { id: sessionId, adminToken, closedAt: null };
  state.picks = {};
  return "opened";
}

/** Stop submissions and stamp the handle. A dropped handle is stamped harmlessly. */
export async function closeRound(fetchFn: FetchLike, session: SessionRef): Promise<void> {
  const { closedAt } = await closeSession(fetchFn, session.id, session.adminToken);
  session.closedAt = closedAt;
}

export type PullOutcome =
  | { kind: "applied"; pickers: number }
  /** A draw is in progress: new pools would desync the wheel from its chosen winner. */
  | { kind: "draw-locked" }
  /** The handle was dropped or replaced meanwhile; the snapshot belongs to no one. */
  | { kind: "stale" };

/** Replace the local picks with the closed session's snapshot. No request during a draw. */
export async function pullRound(
  state: AppState,
  fetchFn: FetchLike,
  session: SessionRef,
  drawLocked: () => boolean,
): Promise<PullOutcome> {
  if (drawLocked()) return { kind: "draw-locked" };
  const snap = await pullSnapshot(fetchFn, session.id, session.adminToken);
  if (state.session !== session) return { kind: "stale" };
  if (drawLocked()) return { kind: "draw-locked" };
  state.picks = snap.picks;
  session.closedAt = snap.closedAt;
  return { kind: "applied", pickers: countPickers(snap.picks) };
}

/**
 * Erase the session from the server and drop its handle. Pulled picks stay: they are
 * local and the draw runs offline from them. False when a reset or a new session took
 * over the handle meanwhile; it is then left alone.
 */
export async function deleteRound(
  state: AppState,
  fetchFn: FetchLike,
  session: SessionRef,
): Promise<boolean> {
  await deleteSession(fetchFn, session.id, session.adminToken);
  if (state.session !== session) return false;
  state.session = null;
  return true;
}
