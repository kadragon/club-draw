import { type Entry, nameError, UNPAIRED_SURROGATE } from "./entries.js";
import { newToken } from "./picks.js";
import { readPicks } from "./state.js";
import type { Participant, PicksMap, Prize, SessionRef } from "./types.js";

/**
 * Operator-side client for the preference-session API (`worker/index.ts`).
 *
 * Network is touched only while opening, closing and pulling; once the snapshot is in
 * `state.picks` the draw never calls back here. `fetch` is injectable so the tests can
 * drive the real Worker in-process instead of mocking the contract.
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SessionPayload {
  participants: Entry[];
  prizes: Entry[];
}

export type PayloadResult =
  | { ok: true; payload: SessionPayload }
  | {
      ok: false;
      error: "no-participants" | "no-prizes" | "blank-name" | "name-too-long" | "invalid-text";
    };

/**
 * The roster and prizes pushed on open, keyed by the LOCAL ids so the pulled picks map
 * lands on `state` without translation. Names are checked with the Worker's rule
 * ({@link nameError}), so the operator gets a reason, not a 400.
 */
export function buildSessionPayload(
  participants: readonly Participant[],
  prizes: readonly Prize[],
): PayloadResult {
  if (participants.length === 0) return { ok: false, error: "no-participants" };
  if (prizes.length === 0) return { ok: false, error: "no-prizes" };
  const errors = [...participants, ...prizes].map(({ id, name }) =>
    UNPAIRED_SURROGATE.test(id) || UNPAIRED_SURROGATE.test(name) ? "invalid-text" : nameError(name),
  );
  for (const error of ["blank-name", "name-too-long", "invalid-text"] as const) {
    if (errors.includes(error)) return { ok: false, error };
  }
  return {
    ok: true,
    payload: {
      participants: participants.map(({ id, name }) => ({ id, name })),
      prizes: prizes.map(({ id, name }) => ({ id, name })),
    },
  };
}

/** Participant link encoded in the QR: one shared URL for the whole session. */
export function pickUrl(origin: string, sessionId: string): string {
  return `${origin}/pick?s=${encodeURIComponent(sessionId)}`;
}

export class SessionApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`session api ${status}: ${code}`);
  }
}

export async function request<T>(fetchFn: FetchLike, url: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(url, init);
  } catch {
    throw new SessionApiError(0, "network");
  }
  const body = (await res.json().catch(() => null)) as (T & { error?: unknown }) | null;
  if (!res.ok || body === null) {
    throw new SessionApiError(
      res.status,
      typeof body?.error === "string" ? body.error : "bad-response",
    );
  }
  return body;
}

export const sessionPath = (id: string, tail = "") =>
  `/api/session/${encodeURIComponent(id)}${tail}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

// The UI rebuilds the payload on every click. Retain the secret for an
// unconfirmed open in this round only, including a reply lost after commit.
const defaultRound = {};
const pendingOpens = new WeakMap<object, Map<string, string>>();

export async function openSession(
  fetchFn: FetchLike,
  payload: SessionPayload,
  round: object = defaultRound,
): Promise<{ sessionId: string; adminToken: string }> {
  const roster = JSON.stringify(payload);
  // Trying a different list offline must not forget a previous unconfirmed open.
  const pending = pendingOpens.get(round) ?? new Map<string, string>();
  pendingOpens.set(round, pending);
  const openToken = pending.get(roster) ?? newToken();
  pending.set(roster, openToken);
  const body = await request<{ sessionId?: unknown; adminToken?: unknown }>(
    fetchFn,
    "/api/session",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, openToken }),
    },
  );
  if (typeof body.sessionId !== "string" || typeof body.adminToken !== "string") {
    throw new SessionApiError(200, "bad-response");
  }
  if (pending.get(roster) === openToken) pending.delete(roster);
  return { sessionId: body.sessionId, adminToken: body.adminToken };
}

export async function closeSession(
  fetchFn: FetchLike,
  id: string,
  token: string,
): Promise<{ closedAt: string }> {
  const body = await request<{ closedAt?: unknown }>(fetchFn, sessionPath(id, "/close"), {
    method: "POST",
    headers: auth(token),
  });
  if (typeof body.closedAt !== "string") throw new SessionApiError(200, "bad-response");
  return { closedAt: body.closedAt };
}

export async function pullSnapshot(
  fetchFn: FetchLike,
  id: string,
  token: string,
): Promise<{ closedAt: string; picks: PicksMap }> {
  const body = await request<{ closedAt?: unknown; picks?: unknown }>(
    fetchFn,
    sessionPath(id, "/snapshot"),
    { method: "GET", headers: auth(token) },
  );
  if (typeof body.closedAt !== "string") throw new SessionApiError(200, "bad-response");
  return { closedAt: body.closedAt, picks: readPicks(body.picks) };
}

/**
 * Erase the session from the server. A 404 means it is already gone, which is the
 * outcome the operator asked for, so it resolves instead of throwing.
 */
export async function deleteSession(fetchFn: FetchLike, id: string, token: string): Promise<void> {
  try {
    await request<{ deleted?: unknown }>(fetchFn, sessionPath(id), {
      method: "DELETE",
      headers: auth(token),
    });
  } catch (err) {
    if (err instanceof SessionApiError && err.status === 404) return;
    throw err;
  }
}

/** How many distinct participants made at least one pick — the operator's pull summary. */
export function countPickers(picks: PicksMap): number {
  return new Set(Object.values(picks).flat()).size;
}

/**
 * Confirm-prompt suffix for actions that drop the session handle (reset, restore).
 * The admin token lives only in that handle, so discarding it strands the server
 * session: no more close, pull, or delete. Guides rather than blocks — a hard block
 * would lock the operator out whenever the server is unreachable.
 */
export function sessionDiscardWarning(session: SessionRef | null): string {
  if (!session) return "";
  const open = session.closedAt === null ? " 서버 세션이 아직 접수 중이며," : "";
  return ` 주의:${open} 계속하면 운영자 토큰이 지워져 서버 세션을 마감·삭제할 수 없습니다. 먼저 '서버에서 세션 삭제'를 권장합니다.`;
}

/** Shown while a dropped session could not be deleted (`SessionRef.deleteOnly`). */
export const NAMES_LEFT_NOTICE =
  "지난 세션의 참가자 이름이 서버에 남아 있습니다. '서버에서 세션 삭제'를 다시 눌러 주세요.";

/** Operator-facing Korean text for an API failure. */
export function sessionErrorMessage(err: unknown): string {
  if (!(err instanceof SessionApiError)) return "알 수 없는 오류가 발생했습니다.";
  switch (err.code) {
    case "network":
      return "서버에 연결할 수 없습니다. 네트워크를 확인하세요.";
    case "unauthorized":
      return "운영자 토큰이 맞지 않습니다.";
    case "not-found":
      return "세션을 찾을 수 없습니다.";
    case "session-open":
      return "접수를 먼저 마감하세요.";
    case "invalid-participants":
      return "명단을 서버가 거부했습니다(중복 id·빈 이름·인원 초과).";
    case "invalid-prizes":
      return "상품 목록을 서버가 거부했습니다(중복 id·빈 이름·개수 초과).";
    default:
      return `서버 오류 (${err.status} ${err.code})`;
  }
}
