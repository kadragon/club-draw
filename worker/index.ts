import { type Entry, nameError, UNPAIRED_SURROGATE } from "../src/entries";
import { newToken, normalizePicks } from "../src/picks";

/**
 * Worker entry: `/api/*` is the preference-session API backed by D1; every other
 * path falls through to the static SPA assets (`run_worker_first` routes only
 * `/api/*` here, the rest is served by the assets layer directly).
 *
 * The draw itself never touches this API — the operator pulls one snapshot after
 * closing and draws offline.
 */

/** The subset of the D1 binding this Worker uses (kept local to avoid a types dependency). */
export interface D1Result<T> {
  results: T[];
  meta: { changes: number };
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<D1Result<T>>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result<unknown>[]>;
}

export interface Env {
  DB: D1Database;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** Upper bounds on session size and id length; generous for a club, small enough to bound a request. */
export const LIMITS = { participants: 2000, prizes: 500, idLength: 100 } as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const fail = (status: number, error: string) => json(status, { error });

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Validate a roster/prize list: non-empty strings within limits, unique ids. */
function readEntries(v: unknown, max: number): Entry[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > max) return null;
  const seen = new Set<string>();
  const out: Entry[] = [];
  for (const item of v) {
    const id = (item as Entry | null)?.id;
    const name = (item as Entry | null)?.name;
    if (typeof id !== "string" || id === "" || id.length > LIMITS.idLength) return null;
    if (typeof name !== "string" || nameError(name) !== null) return null;
    // D1 cannot round-trip lone UTF-16 surrogates through its UTF-8 text columns.
    if (UNPAIRED_SURROGATE.test(id) || UNPAIRED_SURROGATE.test(name)) return null;
    if (seen.has(id)) return null;
    seen.add(id);
    out.push({ id, name });
  }
  return out;
}

function bearer(request: Request): string | null {
  const m = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "");
  return m ? m[1]! : null;
}

interface SessionRow {
  admin_token_hash: string;
  closed_at: string | null;
}

async function createSession(request: Request, env: Env): Promise<Response> {
  const body = (await readJson(request)) as {
    participants?: unknown;
    prizes?: unknown;
    openToken?: unknown;
  } | null;
  const participants = readEntries(body?.participants, LIMITS.participants);
  if (!participants) return fail(400, "invalid-participants");
  const prizes = readEntries(body?.prizes, LIMITS.prizes);
  if (!prizes) return fail(400, "invalid-prizes");

  const token = body?.openToken;
  if (token !== undefined && (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))) {
    return fail(400, "invalid-open-token");
  }
  // Bind the public id to both the secret and the validated rows. Replaying
  // the same open can only conflict with identical data, never mix rosters.
  const adminToken = token ?? newToken();
  const sessionId = token
    ? await sha256Hex(JSON.stringify([token, participants, prizes]))
    : crypto.randomUUID();
  // json_each keeps each insert one statement regardless of roster size (D1 caps bound params).
  const [created] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO session (id, admin_token_hash, closed_at, created_at) VALUES (?1, ?2, NULL, ?3)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(sessionId, await sha256Hex(adminToken), new Date().toISOString()),
    env.DB.prepare(
      `INSERT INTO session_participant (session_id, participant_id, name)
       SELECT ?1, json_extract(value, '$.id'), json_extract(value, '$.name')
       FROM json_each(?2) WHERE true ON CONFLICT(session_id, participant_id) DO NOTHING`,
    ).bind(sessionId, JSON.stringify(participants)),
    env.DB.prepare(
      `INSERT INTO session_prize (session_id, prize_id, name, ord)
       SELECT ?1, json_extract(value, '$.id'), json_extract(value, '$.name'), CAST(key AS INTEGER)
       FROM json_each(?2) WHERE true ON CONFLICT(session_id, prize_id) DO NOTHING`,
    ).bind(sessionId, JSON.stringify(prizes)),
  ]);
  return json(created!.meta.changes ? 201 : 200, { sessionId, adminToken });
}

async function getSession(env: Env, id: string): Promise<Response> {
  // Read the form's availability and contents at the same point in time.
  const [status, participants, prizes] = await env.DB.batch([
    env.DB.prepare("SELECT closed_at FROM session WHERE id = ?1").bind(id),
    env.DB.prepare(
      "SELECT participant_id AS id, name FROM session_participant WHERE session_id = ?1 ORDER BY rowid",
    ).bind(id),
    env.DB.prepare(
      "SELECT prize_id AS id, name FROM session_prize WHERE session_id = ?1 ORDER BY ord",
    ).bind(id),
  ]);
  const session = status!.results[0] as Pick<SessionRow, "closed_at"> | undefined;
  if (!session) return fail(404, "not-found");
  return json(200, {
    closed: session.closed_at !== null,
    participants: participants!.results,
    prizes: prizes!.results,
  });
}

/**
 * Submit or replace one participant's picks.
 *
 * Delete and insert run in one D1 batch (a transaction), and each carries its own
 * guard, so no check-then-write race exists: the delete only removes rows holding
 * the caller's claim hash, and the insert only lands when no rows for that
 * participant remain and the session is still open. A zero-row insert therefore
 * means nothing changed, and the reason is read back afterwards.
 */
async function submitPicks(request: Request, env: Env, id: string): Promise<Response> {
  const body = (await readJson(request)) as {
    participantId?: unknown;
    prizeIds?: unknown;
    claimToken?: unknown;
    initialClaimToken?: unknown;
    claimStorage?: unknown;
    editSequence?: unknown;
    editCache?: unknown;
  } | null;
  const participantId = body?.participantId;
  const session = await env.DB.prepare(
    `SELECT EXISTS (
       SELECT 1 FROM session_participant WHERE session_id = ?1 AND participant_id = ?2
     ) AS member FROM session WHERE id = ?1`,
  )
    .bind(id, typeof participantId === "string" ? participantId : null)
    .first<{ member: number }>();
  if (!session) return fail(404, "not-found");
  if (!session.member) return fail(400, "unknown-participant");

  const prizeRows = await env.DB.prepare("SELECT prize_id FROM session_prize WHERE session_id = ?1")
    .bind(id)
    .all<{ prize_id: string }>();
  // Only deletion can empty a session's prize list after the membership check.
  if (prizeRows.results.length === 0) return fail(404, "not-found");
  const normalized = normalizePicks(
    prizeRows.results.map((r) => r.prize_id),
    body?.prizeIds as string[],
  );
  if (!normalized.ok) return fail(400, normalized.error);
  if (normalized.prizeIds.length === 0) return fail(400, "empty");

  const supplied = typeof body?.claimToken === "string" && body.claimToken !== "";
  const initial = typeof body?.initialClaimToken === "string" ? body.initialClaimToken : "";
  const claimToken = supplied ? (body!.claimToken as string) : initial || newToken();
  const claimHash = await sha256Hex(claimToken);
  // Old tabs write a session-wide cache that cannot update a participant key.
  // Upgrade on the first individual save and never let a legacy write replace it.
  const individual = body?.claimStorage === "participant";
  const baseHash = individual ? `participant:${claimHash}` : claimHash;
  const sequence = body?.editSequence;
  if (
    sequence !== undefined &&
    (!supplied ||
      !individual ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence <= 0)
  )
    return fail(400, "invalid-edit-sequence");
  // Only a sequenced edit can replace a sequenced row. Compare in the DELETE
  // itself so a delayed request cannot pass a check before a newer commit.
  // Older clients send a sequence but cannot update the dedicated edit key.
  // The numeric prefix remains readable by SQLite's integer cast.
  const editCache = body?.editCache === true;
  const storedHash =
    sequence === undefined ? baseHash : `${baseHash}:${sequence}${editCache ? ":edit" : ""}`;
  const open = "EXISTS (SELECT 1 FROM session WHERE id = ?1 AND closed_at IS NULL)";

  // An unconfirmed PUT can arrive after a successful retry. Only an edit may replace rows.
  const [, inserted] = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM pick WHERE session_id = ?1 AND participant_id = ?2 AND ${open}
       AND (claim_hash IN (?3, ?4) OR (
         (?6 = 1 OR substr(claim_hash, -5) <> ':edit')
         AND instr(claim_hash, ?4 || ':') = 1 AND CAST(substr(claim_hash, length(?4) + 2) AS INTEGER) < ?5
       ))`,
    ).bind(
      id,
      participantId,
      supplied ? claimHash : null,
      supplied ? baseHash : null,
      sequence ?? null,
      editCache ? 1 : 0,
    ),
    env.DB.prepare(
      `INSERT INTO pick (session_id, participant_id, prize_id, claim_hash, at)
       SELECT ?1, ?2, value, ?3, ?4 FROM json_each(?5)
       WHERE ${open}
         AND NOT EXISTS (SELECT 1 FROM pick WHERE session_id = ?1 AND participant_id = ?2)`,
    ).bind(
      id,
      participantId,
      storedHash,
      new Date().toISOString(),
      JSON.stringify(normalized.prizeIds),
    ),
  ]);
  if (inserted!.meta.changes > 0) return json(200, { claimToken });

  // A lost reply can cause the same edit to arrive twice. Read the session
  // and its current selection together, without rewriting the submission.
  const { results } = await env.DB.prepare(
    `SELECT s.closed_at, p.claim_hash, p.prize_id FROM session s
     LEFT JOIN pick p ON p.session_id = s.id AND p.participant_id = ?2
     WHERE s.id = ?1`,
  )
    .bind(id, participantId)
    .all<{ closed_at: string | null; claim_hash: string | null; prize_id: string | null }>();
  const now = results[0];
  if (!now) return fail(404, "not-found");
  if (now.closed_at !== null) return fail(409, "session-closed");
  if (
    sequence !== undefined &&
    results.length === normalized.prizeIds.length &&
    results.every(
      (row) =>
        row.claim_hash === storedHash &&
        row.prize_id !== null &&
        normalized.prizeIds.includes(row.prize_id),
    )
  ) {
    return json(200, { claimToken });
  }
  const sameClaim = now.claim_hash === baseHash || now.claim_hash?.startsWith(`${baseHash}:`);
  if (supplied && sameClaim) return fail(409, "stale-edit");
  if (initial && sameClaim) return fail(409, "claim-exists");
  return supplied ? fail(403, "bad-claim") : fail(409, "already-submitted");
}

/** Load the session and check the operator token; returns the row or an error response. */
async function authorize(request: Request, env: Env, id: string): Promise<SessionRow | Response> {
  const session = await env.DB.prepare(
    "SELECT admin_token_hash, closed_at FROM session WHERE id = ?1",
  )
    .bind(id)
    .first<SessionRow>();
  if (!session) return fail(404, "not-found");
  const token = bearer(request);
  if (!token || (await sha256Hex(token)) !== session.admin_token_hash) {
    return fail(401, "unauthorized");
  }
  return session;
}

async function closeSession(request: Request, env: Env, id: string): Promise<Response> {
  const session = await authorize(request, env, id);
  if (session instanceof Response) return session;
  if (session.closed_at !== null) return json(200, { closedAt: session.closed_at });
  const closedAt = new Date().toISOString();
  // Read the winning close timestamp in the same transaction as the guarded update.
  const [, result] = await env.DB.batch([
    env.DB.prepare("UPDATE session SET closed_at = ?2 WHERE id = ?1 AND closed_at IS NULL").bind(
      id,
      closedAt,
    ),
    env.DB.prepare("SELECT closed_at FROM session WHERE id = ?1").bind(id),
  ]);
  const row = result!.results[0] as SessionRow | undefined;
  if (!row) return fail(404, "not-found");
  return json(200, { closedAt: row.closed_at });
}

/** Closed-only: the draw must read a selection set that can no longer change. */
async function snapshot(request: Request, env: Env, id: string): Promise<Response> {
  const session = await authorize(request, env, id);
  if (session instanceof Response) return session;
  if (session.closed_at === null) return fail(409, "session-open");
  const [prizes, picks] = await env.DB.batch([
    env.DB.prepare("SELECT prize_id FROM session_prize WHERE session_id = ?1 ORDER BY ord").bind(
      id,
    ),
    env.DB.prepare(
      `SELECT pick.prize_id, pick.participant_id FROM pick
       JOIN session_participant sp
         ON sp.session_id = pick.session_id AND sp.participant_id = pick.participant_id
       WHERE pick.session_id = ?1 ORDER BY sp.rowid`,
    ).bind(id),
  ]);
  // Deletion after authorization must not overwrite offline picks with an empty snapshot.
  if (prizes!.results.length === 0) return fail(404, "not-found");
  const map: Record<string, string[]> = Object.create(null);
  for (const r of prizes!.results as { prize_id: string }[]) map[r.prize_id] = [];
  for (const r of picks!.results as { prize_id: string; participant_id: string }[]) {
    map[r.prize_id]?.push(r.participant_id);
  }
  return json(200, { closedAt: session.closed_at, picks: map });
}

/**
 * Operator-only erase of everything the session put on the server (roster names
 * included). Retention is manual: nothing expires on its own, so this is the path
 * that takes the names back off D1 after the event.
 */
async function deleteSession(request: Request, env: Env, id: string): Promise<Response> {
  const session = await authorize(request, env, id);
  if (session instanceof Response) return session;
  await env.DB.batch(
    ["pick", "session_prize", "session_participant"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE session_id = ?1`).bind(id))
      .concat(env.DB.prepare("DELETE FROM session WHERE id = ?1").bind(id)),
  );
  return json(200, { deleted: true });
}

async function handleApi(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method;
  if (path === "/api/session") {
    return method === "POST" ? createSession(request, env) : fail(405, "method-not-allowed");
  }
  const m = /^\/api\/session\/([^/]+)(?:\/(pick|close|snapshot))?$/.exec(path);
  if (!m) return fail(404, "not-found");
  let id: string;
  try {
    id = decodeURIComponent(m[1]!);
  } catch {
    return fail(404, "not-found");
  }
  const tail = m[2] ?? "";
  if (tail === "" && method === "DELETE") return deleteSession(request, env, id);
  const expected = { "": "GET", pick: "PUT", close: "POST", snapshot: "GET" }[tail];
  if (method !== expected) return fail(405, "method-not-allowed");
  switch (m[2]) {
    case "pick":
      return submitPicks(request, env, id);
    case "close":
      return closeSession(request, env, id);
    case "snapshot":
      return snapshot(request, env, id);
    default:
      return getSession(env, id);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/api" || path.startsWith("/api/")) return handleApi(request, env, path);
    return env.ASSETS.fetch(request);
  },
};
