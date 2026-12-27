// Operator session steps applied to the app state: request, then apply. Every step
// awaits the network, and the operator can reset, restore or start a draw meanwhile,
// so each one re-checks what it is about to write to. That rule lives here, not in the
// callers. No DOM: the caller persists, renders and words the outcome.

import {
  closeSession,
  countPickers,
  deleteSession,
  type FetchLike,
  NAMES_LEFT_NOTICE,
  openSession,
  pullSnapshot,
  type SessionPayload,
  sessionDiscardWarning,
  sessionErrorMessage,
} from "./session.js";
import { type AppState, detachDeletedSession, hasDisplacedSession, sharesId } from "./state.js";
import type { SessionRef } from "./types.js";

/** Recompute the waiting notice without taking over another tab's session. */
export function displacedNotice(state: AppState): string {
  if (state.session || !hasDisplacedSession()) return "";
  const action =
    Object.keys(state.picks).length > 0
      ? "이번 추첨을 마치고 세션 초기화를 한 뒤 새로고침하면"
      : "새로고침하면";
  return `다른 탭에서 연 세션이 남아 있습니다. ${action} 여기에 나타납니다.`;
}

/**
 * Run one operator step and return the text to show when it fails, null otherwise. An error
 * that arrives after a reset or restore is the old round's and stays silent, except that of
 * a delete: the names it should have erased are still on the server.
 */
export async function attemptStep(
  state: AppState,
  step: () => Promise<unknown>,
): Promise<string | null> {
  const { records } = state;
  try {
    await step();
    return null;
  } catch (err) {
    // Only a delete, of the session or of an open's orphan, can run on or leave this handle.
    if (state.session?.deleteOnly) return `${sessionErrorMessage(err)} ${NAMES_LEFT_NOTICE}`;
    // A reset or restore always starts a new records array.
    return state.records === records ? sessionErrorMessage(err) : null;
  }
}

/** What {@link openRound} needs from the caller while a draw may be running. */
export interface OpenHooks {
  /** Resolves once no draw is running (at once when none is). */
  settled: () => Promise<void>;
  /**
   * The handle is in `state.session`: store it now, a reload would lose the token. A
   * delete-only one is the orphan of a round that is gone.
   */
  hold: (session: SessionRef) => void;
  /** The server deleted this held orphan: drop it from storage. */
  release: (orphan: SessionRef) => void;
}

export type OpenOutcome =
  | "opened"
  /** Every participant or every prize was replaced meanwhile. */
  | "roster-replaced"
  /** The session results were reset meanwhile, which drops any session with them. */
  | "reset";

/**
 * Open a session for `payload` and make it the current one. Nothing is applied when the
 * round it was opened for is gone: the server roster or prizes would match nothing
 * locally and every prize would silently fall back. The orphan session is then deleted,
 * and its handle is kept as a delete-only one until that has worked; a delete that fails
 * throws, see {@link eraseSession}.
 *
 * During a draw only the handle is stored; clearing the picks changes the pool, and
 * deleting an orphan is a request, so both wait until the draw has settled. Until then the
 * earlier picks count as expired, so no save pairs them with the new session.
 */
export async function openRound(
  state: AppState,
  fetchFn: FetchLike,
  payload: SessionPayload,
  { settled, hold, release }: OpenHooks,
): Promise<OpenOutcome> {
  const { records } = state;
  const participantIds = payload.participants.map((e) => e.id);
  const prizeIds = payload.prizes.map((e) => e.id);
  const lost = (): Exclude<OpenOutcome, "opened"> | null => {
    if (!sharesId(participantIds, state.participants)) return "roster-replaced";
    if (!sharesId(prizeIds, state.prizes)) return "roster-replaced";
    // A reset keeps the ids but always starts a new records array.
    return state.records === records ? null : "reset";
  };

  const { sessionId, adminToken } = await openSession(fetchFn, payload, records);
  const outcome = lost();
  const session: SessionRef = { id: sessionId, adminToken, closedAt: null };
  if (outcome !== null) session.deleteOnly = true;
  else state.picksExpired = true;
  state.session = session;
  hold(session);
  await settled();
  if (outcome !== null) {
    await eraseSession(state, fetchFn, session);
    if (state.session === session) state.session = null;
    release(session);
    return outcome;
  }
  // Picks from any earlier round belong to that round's session, not this one.
  state.picks = {};
  state.picksExpired = false;
  return "opened";
}

/**
 * Stop submissions and stamp the handle. A dropped handle is stamped harmlessly.
 * No request during a draw.
 */
export async function closeRound(
  fetchFn: FetchLike,
  session: SessionRef,
  drawLocked: () => boolean,
): Promise<"closed" | "draw-locked"> {
  if (drawLocked()) return "draw-locked";
  const { closedAt } = await closeSession(fetchFn, session.id, session.adminToken);
  session.closedAt = closedAt;
  return "closed";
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
 * Delete the session on the server. Nothing there expires, and the handle holds the only
 * token. When the request fails and a reset or restore dropped the handle meanwhile, it
 * comes back as a delete-only one.
 */
async function eraseSession(
  state: AppState,
  fetchFn: FetchLike,
  session: SessionRef,
): Promise<void> {
  try {
    await deleteSession(fetchFn, session.id, session.adminToken);
  } catch (err) {
    state.session ??= { ...session, deleteOnly: true };
    throw err;
  }
}

/**
 * Erase the session from the server and drop its handle. Pulled picks stay: they are
 * local and the draw runs offline from them. "stale" when a reset or a new session took
 * over the handle meanwhile; it is then left alone. No request during a draw.
 */
export async function deleteRound(
  state: AppState,
  fetchFn: FetchLike,
  session: SessionRef,
  drawLocked: () => boolean,
): Promise<"deleted" | "stale" | "draw-locked"> {
  if (drawLocked()) return "draw-locked";
  await eraseSession(state, fetchFn, session);
  if (state.session !== session) return "stale";
  detachDeletedSession(state, session);
  return "deleted";
}

/**
 * Ask before an action that drops the session handle (reset, restore). `ask` gets the
 * token warning for the current session. A session that arrives while the prompt is open
 * was not in that warning, so the operator is asked again before its token is dropped.
 */
export async function confirmDiscard(
  state: AppState,
  ask: (warning: string) => Promise<boolean>,
): Promise<boolean> {
  for (;;) {
    const shown = state.session;
    if (!(await ask(sessionDiscardWarning(shown)))) return false;
    if (state.session === null || state.session === shown) return true;
  }
}
