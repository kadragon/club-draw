import type { Entry } from "./entries.js";
import { MAX_PICKS, newToken } from "./picks.js";
import { type FetchLike, request, SessionApiError, sessionPath } from "./session.js";

/**
 * Participant-side logic for `pick.html`: roster search, the per-device claim store,
 * and the two API calls a participant makes. DOM-free so vitest covers it; the page
 * wiring lives in `pick.ts`.
 */

export interface PickSession {
  closed: boolean;
  participants: Entry[];
  prizes: Entry[];
}

/** What this device remembers about one participant's submission. */
export interface Claim {
  claimToken: string;
  editSequence?: number;
  prizeIds: string[];
}

export type Claims = Record<string, Claim>;

const squash = (s: string) => s.replace(/\s+/g, "").toLowerCase();

/**
 * Roster entries whose name contains `query`, ignoring case and whitespace. A blank
 * query matches nothing so the page never lists the whole roster at once.
 */
export function searchRoster(roster: readonly Entry[], query: string, limit = 20): Entry[] {
  const q = squash(query);
  if (q === "") return [];
  const out: Entry[] = [];
  // Keep roster order, displacing the last partial match only for a later full name.
  const partials: number[] = [];
  for (const entry of roster) {
    const name = squash(entry.name);
    if (!name.includes(q)) continue;
    if (out.length >= limit) {
      if (name !== q) continue;
      const last = partials.pop();
      if (last === undefined) break;
      out.splice(last, 1);
    }
    if (name !== q) partials.push(out.length);
    out.push(entry);
  }
  return out;
}

/** Legacy localStorage key for all claims in one session. */
export function claimKey(sessionId: string): string {
  return `club-draw:pick:${sessionId}`;
}

/** Parse the stored claims, dropping anything malformed rather than failing the page. */
export function readClaims(raw: string | null): Claims {
  const out: Claims = Object.create(null);
  let parsed: unknown;
  try {
    parsed = raw === null ? null : JSON.parse(raw);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
  for (const [participantId, v] of Object.entries(parsed)) {
    const c = v as Partial<Claim> | null;
    if (typeof c?.claimToken !== "string" || c.claimToken === "") continue;
    const prizeIds = Array.isArray(c.prizeIds)
      ? c.prizeIds.filter((id): id is string => typeof id === "string")
      : [];
    out[participantId] = {
      claimToken: c.claimToken,
      prizeIds,
      ...(Number.isSafeInteger(c.editSequence) && c.editSequence! > 0
        ? { editSequence: c.editSequence }
        : {}),
    };
  }
  return out;
}

export function withClaim(claims: Claims, participantId: string, claim: Claim): Claims {
  return Object.assign(Object.create(null), claims, { [participantId]: claim });
}

// Separate keys prevent tabs with stale copies of the session from overwriting each other.
function participantKey(sessionId: string, participantId: string): string {
  return `club-draw:claim:${JSON.stringify([sessionId, participantId])}`;
}

// Index once per roster load. Without Web Locks each sequence owns its key,
// so a delayed writer cannot replace a higher sequence between check and write.
function editKeys(): Map<string, string[]> {
  const keys = new Map<string, string[]>();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith("club-draw:claim:")) continue;
    const split = key.lastIndexOf(":edit:");
    if (split < 0) continue;
    const participant = key.slice(0, split);
    const edits = keys.get(participant) ?? [];
    edits.push(key);
    keys.set(participant, edits);
  }
  return keys;
}

// Older tabs can still store a late response under the original participant key.
// Once a sequenced edit succeeds the Worker refuses all unsequenced replacements.
function storedClaim(key: string, id: string, edits: readonly string[] = []): Claim | undefined {
  const edit = localStorage.getItem(`${key}:edit`);
  let confirmed = edit ? readClaims(edit)[id] : undefined;
  for (const version of edits) {
    const claim = readClaims(localStorage.getItem(version))[id];
    if (
      claim?.editSequence &&
      version === `${key}:edit:${claim.editSequence}` &&
      claim.editSequence > (confirmed?.editSequence ?? 0)
    ) {
      confirmed = claim;
    }
  }
  const raw = localStorage.getItem(key);
  const original = raw ? readClaims(raw)[id] : undefined;
  if (!confirmed) return original;
  return original?.claimToken === confirmed.claimToken &&
    (original.editSequence ?? 0) > (confirmed.editSequence ?? 0)
    ? original
    : confirmed;
}

export function loadClaims(sessionId: string, participants: readonly Entry[]): Claims {
  let claims: Claims = Object.create(null);
  try {
    claims = readClaims(localStorage.getItem(claimKey(sessionId)));
    const edits = editKeys();
    for (const { id } of participants) {
      const key = participantKey(sessionId, id);
      const claim = storedClaim(key, id, edits.get(key));
      if (claim) claims[id] = claim;
    }
  } catch {
    // Storage blocked. Keep any claims already read.
  }
  return claims;
}

export async function saveClaim(
  sessionId: string,
  participantId: string,
  claim: Claim,
): Promise<boolean | "stale-edit"> {
  const key = participantKey(sessionId, participantId);
  const save = (locked: boolean): boolean | "stale-edit" => {
    // Another tab may have confirmed a newer edit while this reply was in flight.
    const saved = storedClaim(key, participantId, editKeys().get(key));
    if (
      saved?.claimToken === claim.claimToken &&
      (saved.editSequence ?? 0) > (claim.editSequence ?? 0)
    ) {
      return "stale-edit";
    }
    const value = JSON.stringify({ [participantId]: claim });
    if (claim.editSequence === undefined || locked) {
      localStorage.setItem(claim.editSequence === undefined ? key : `${key}:edit`, value);
      return true;
    }
    const prefix = `${key}:edit:`;
    localStorage.setItem(prefix + claim.editSequence, value);
    // Recheck after writing. Only remove lower sequences, even if another tab
    // publishes a newer edit during cleanup.
    const edits = editKeys().get(key) ?? [];
    const latest = storedClaim(key, participantId, edits)?.editSequence ?? claim.editSequence;
    for (const version of edits) {
      if (Number(version.slice(prefix.length)) < latest) localStorage.removeItem(version);
    }
    return latest > claim.editSequence ? "stale-edit" : true;
  };
  try {
    // Keep the check and write together across tabs where Web Locks are available.
    const locks = globalThis.navigator?.locks;
    return locks ? await locks.request(key, () => save(true)) : save(false);
  } catch {
    // The submission succeeded. In-memory editing still works until reload.
    return false;
  }
}

const isEntries = (v: unknown): v is Entry[] =>
  Array.isArray(v) &&
  v.every((e) => typeof e?.id === "string" && typeof (e as Entry).name === "string");

export async function fetchPickSession(fetchFn: FetchLike, id: string): Promise<PickSession> {
  const body = await request<Partial<PickSession>>(fetchFn, sessionPath(id), { method: "GET" });
  if (
    typeof body.closed !== "boolean" ||
    !isEntries(body.participants) ||
    !isEntries(body.prizes)
  ) {
    throw new SessionApiError(200, "bad-response");
  }
  return { closed: body.closed, participants: body.participants, prizes: body.prizes };
}

// Keep an unconfirmed first submission separate from the claims shown as submitted.
// A retry in this page must work even if the Worker committed before the reply was lost.
const pendingClaims = new Map<string, string>();

// Reserve before sending, even when the reply never arrives. Keep the counter
// across reloads and tabs, with an in-page fallback when storage is blocked.
let lastSequence = 0;
function nextEditSequence(): number {
  const key = "club-draw:edit-sequence";
  lastSequence = Math.max(Date.now(), lastSequence + 1);
  try {
    const stored = Number(localStorage.getItem(key));
    if (Number.isSafeInteger(stored + 1) && stored >= lastSequence) lastSequence = stored + 1;
    localStorage.setItem(key, String(lastSequence));
  } catch {
    // The current page can still order its own edits.
  }
  return lastSequence;
}

export async function submitPicks(
  fetchFn: FetchLike,
  id: string,
  submission: { participantId: string; prizeIds: string[]; claimToken?: string },
): Promise<{ claimToken: string; editSequence?: number }> {
  const key = participantKey(id, submission.participantId);
  const initialClaimToken = submission.claimToken
    ? undefined
    : (pendingClaims.get(key) ?? newToken());
  if (initialClaimToken) pendingClaims.set(key, initialClaimToken);
  const editSequence = submission.claimToken ? nextEditSequence() : undefined;
  try {
    const body = await request<{ claimToken?: unknown }>(fetchFn, sessionPath(id, "/pick"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...submission,
        initialClaimToken,
        editSequence,
        editCache: editSequence === undefined ? undefined : true,
        claimStorage: "participant",
      }),
    });
    if (typeof body.claimToken !== "string") throw new SessionApiError(200, "bad-response");
    pendingClaims.delete(key);
    return { claimToken: body.claimToken, editSequence };
  } catch (err) {
    // Only the matching pending claim can promote this retry to a confirmed edit.
    if (initialClaimToken && err instanceof SessionApiError && err.code === "claim-exists") {
      return submitPicks(fetchFn, id, { ...submission, claimToken: initialClaimToken });
    }
    throw err;
  }
}

/** Participant-facing Korean text for an API failure. */
export function pickErrorMessage(err: unknown): string {
  if (!(err instanceof SessionApiError)) return "알 수 없는 오류가 발생했습니다.";
  switch (err.code) {
    case "network":
      return "서버에 연결할 수 없습니다. 네트워크를 확인하고 다시 시도하세요.";
    case "not-found":
      return "접수 세션을 찾을 수 없습니다. QR을 다시 찍어 주세요.";
    case "session-closed":
      return "접수가 마감되어 더 이상 제출하거나 수정할 수 없습니다.";
    case "already-submitted":
      return "이미 제출한 이름입니다. 처음 제출한 기기에서만 수정할 수 있습니다.";
    case "stale-edit":
      return "더 최근에 저장된 선택이 있습니다. 다시 확인하고 제출하세요.";
    case "bad-claim":
      return "이 기기의 제출 기록이 서버와 맞지 않아 수정할 수 없습니다.";
    case "too-many":
      return `상품은 최대 ${MAX_PICKS}개까지 고를 수 있습니다.`;
    case "unknown-prize":
    case "unknown-participant":
      return "명단 또는 상품 정보가 바뀌었습니다. 페이지를 새로고침하세요.";
    case "empty":
      return "상품을 1개 이상 고르세요.";
    default:
      return `서버 오류 (${err.status} ${err.code})`;
  }
}
