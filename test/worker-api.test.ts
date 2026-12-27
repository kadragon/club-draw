import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import initSql from "../migrations/0001_init.sql?raw";
import {
  fetchPickSession as clientFetchPick,
  submitPicks as clientSubmit,
} from "../src/pick-client";
import {
  closeSession as clientClose,
  deleteSession as clientDelete,
  openSession as clientOpen,
  pullSnapshot as clientPull,
} from "../src/session";
import worker, { type Env } from "../worker/index";

/**
 * Contract tests for the preference-session API against a real local D1
 * (workerd via wrangler's platform proxy, in-memory, migrations applied fresh).
 */

let proxy: Awaited<ReturnType<typeof getPlatformProxy>>;
let env: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy({ configPath: "test/wrangler.jsonc", persist: false });
  env = {
    DB: (proxy.env as unknown as Env).DB,
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
  };
  const sql = initSql.replace(/--.*$/gm, "");
  const statements = sql
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

function call(method: string, path: string, body?: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  return worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
    }),
    env,
  );
}

const roster = {
  participants: [
    { id: "p1", name: "김하나" },
    { id: "p2", name: "이둘" },
    { id: "p3", name: "박셋" },
  ],
  prizes: [
    { id: "a", name: "A" },
    { id: "b", name: "B" },
    { id: "c", name: "C" },
    { id: "d", name: "D" },
  ],
};

async function openSession(): Promise<{ sessionId: string; adminToken: string }> {
  const res = await call("POST", "/api/session", roster);
  expect(res.status).toBe(201);
  return (await res.json()) as { sessionId: string; adminToken: string };
}

function pick(sessionId: string, body: Record<string, unknown>): Promise<Response> {
  return call("PUT", `/api/session/${sessionId}/pick`, body);
}

describe("session creation", () => {
  it("recovers the same open after an intervening offline attempt with an extra prize", async () => {
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    let originalId = "";
    await expect(
      clientOpen(async (url, init) => {
        const response = await fetchApi(url, init);
        originalId = ((await response.json()) as { sessionId: string }).sessionId;
        throw new TypeError("reply lost");
      }, roster),
    ).rejects.toMatchObject({ code: "network" });
    await expect(
      clientOpen(
        async () => {
          throw new TypeError("offline");
        },
        { ...roster, prizes: [...roster.prizes, { id: "extra", name: "Extra" }] },
      ),
    ).rejects.toMatchObject({ code: "network" });
    const recovered = await clientOpen(fetchApi, roster);
    expect(recovered.sessionId).toBe(originalId);
    await clientDelete(fetchApi, recovered.sessionId, recovered.adminToken);
  });
  it("returns an id and token, stores only the token hash, and serves roster in order", async () => {
    const { sessionId, adminToken } = await openSession();
    expect(adminToken.length).toBeGreaterThanOrEqual(40);
    const row = await env.DB.prepare("SELECT admin_token_hash FROM session WHERE id = ?1")
      .bind(sessionId)
      .first<{ admin_token_hash: string }>();
    expect(row!.admin_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.admin_token_hash).not.toBe(adminToken);

    const res = await call("GET", `/api/session/${sessionId}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ closed: false, ...roster });
  });

  it("does not reopen a closed session or replace its picks on replay", async () => {
    const create = (openToken: string) => call("POST", "/api/session", { ...roster, openToken });
    expect((await create("short")).status).toBe(400);
    const token = "a".repeat(43);
    const first = await create(token);
    expect(first.status).toBe(201);
    const { sessionId, adminToken } = (await first.json()) as Awaited<
      ReturnType<typeof clientOpen>
    >;
    await pick(sessionId, { participantId: "p1", prizeIds: ["a"] });
    await call("POST", `/api/session/${sessionId}/close`, undefined, adminToken);

    const replay = await create(token);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ sessionId, adminToken });
    const snapshot = await call("GET", `/api/session/${sessionId}/snapshot`, undefined, adminToken);
    expect(await snapshot.json()).toMatchObject({ picks: { a: ["p1"] } });
  });

  it("rejects duplicate participant ids and empty prize lists", async () => {
    const dup = { ...roster, participants: [roster.participants[0], roster.participants[0]] };
    expect((await call("POST", "/api/session", dup)).status).toBe(400);
    expect((await call("POST", "/api/session", { ...roster, prizes: [] })).status).toBe(400);
  });

  it("rejects unpaired surrogates before D1 changes names or ids", async () => {
    const badName = await call("POST", "/api/session", {
      ...roster,
      participants: [{ id: "p1", name: "A\ud800" }],
    });
    const badId = await call("POST", "/api/session", {
      ...roster,
      prizes: [{ id: "a\udc00", name: "A" }],
    });
    expect([badName.status, badId.status]).toEqual([400, 400]);
    expect(await badName.json()).toEqual({ error: "invalid-participants" });
    expect(await badId.json()).toEqual({ error: "invalid-prizes" });

    const payload = { ...roster, prizes: [{ id: "🎁", name: "Prize 🎁" }] };
    const opened = await call("POST", "/api/session", payload);
    const { sessionId } = (await opened.json()) as { sessionId: string };
    const view = await call("GET", `/api/session/${sessionId}`);
    expect(await view.json()).toEqual({ closed: false, ...payload });
  });

  it("takes a 100-character name and rejects a longer or blank one", async () => {
    const open = (name: string) =>
      call("POST", "/api/session", { ...roster, participants: [{ id: "p1", name }] });
    expect((await open("x".repeat(100))).status).toBe(201);
    for (const name of ["x".repeat(101), "", "  "]) {
      const res = await open(name);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid-participants" });
    }
  });

  it("shows the closed form if the operator closes before the roster is read", async () => {
    const { sessionId, adminToken } = await openSession();
    const path = `/api/session/${sessionId}`;
    const view = await clientFetchPick(
      (url, init) =>
        worker.fetch(new Request(`http://local${url}`, init), {
          ...env,
          DB: {
            prepare: (sql) => env.DB.prepare(sql),
            async batch(statements) {
              const closed = await call("POST", `${path}/close`, undefined, adminToken);
              expect(closed.status).toBe(200);
              return env.DB.batch(statements);
            },
          },
        }),
      sessionId,
    );
    expect(view).toEqual({ closed: true, ...roster });
  });

  it("404s an unknown session", async () => {
    expect((await call("GET", "/api/session/nope")).status).toBe(404);
  });
});

describe("pick submission", () => {
  it("accepts a first submission and returns a claim token", async () => {
    const { sessionId } = await openSession();
    const res = await pick(sessionId, { participantId: "p1", prizeIds: ["a", "b"] });
    expect(res.status).toBe(200);
    const { claimToken } = (await res.json()) as { claimToken: string };
    expect(typeof claimToken).toBe("string");
  });

  it("rejects a duplicate submission without a token with 409", async () => {
    const { sessionId } = await openSession();
    await pick(sessionId, { participantId: "p1", prizeIds: ["a"] });
    const res = await pick(sessionId, { participantId: "p1", prizeIds: ["b"] });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already-submitted" });
  });

  it("rejects four picks", async () => {
    const { sessionId } = await openSession();
    const res = await pick(sessionId, { participantId: "p1", prizeIds: ["a", "b", "c", "d"] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "too-many" });
  });

  it("rejects unknown participants, unknown prizes, and an empty selection", async () => {
    const { sessionId } = await openSession();
    expect((await pick(sessionId, { participantId: "zz", prizeIds: ["a"] })).status).toBe(400);
    expect((await pick(sessionId, { participantId: "p1", prizeIds: ["x"] })).status).toBe(400);
    expect((await pick(sessionId, { participantId: "p1", prizeIds: [] })).status).toBe(400);
  });

  it("replaces picks atomically with the right token and rejects a wrong one", async () => {
    const { sessionId, adminToken } = await openSession();
    const first = await pick(sessionId, { participantId: "p1", prizeIds: ["a", "b"] });
    const { claimToken } = (await first.json()) as { claimToken: string };

    const bad = await pick(sessionId, { participantId: "p1", prizeIds: ["c"], claimToken: "x" });
    expect(bad.status).toBe(403);

    const edit = await pick(sessionId, { participantId: "p1", prizeIds: ["c"], claimToken });
    expect(edit.status).toBe(200);

    await call("POST", `/api/session/${sessionId}/close`, undefined, adminToken);
    const snap = await call("GET", `/api/session/${sessionId}/snapshot`, undefined, adminToken);
    const { picks } = (await snap.json()) as { picks: Record<string, string[]> };
    expect(picks).toEqual({ a: [], b: [], c: ["p1"], d: [] });
  });

  it("rejects submissions after close", async () => {
    const { sessionId, adminToken } = await openSession();
    const first = await pick(sessionId, { participantId: "p1", prizeIds: ["a"] });
    const { claimToken } = (await first.json()) as { claimToken: string };
    expect(
      (await call("POST", `/api/session/${sessionId}/close`, undefined, adminToken)).status,
    ).toBe(200);

    const late = await pick(sessionId, { participantId: "p2", prizeIds: ["a"] });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "session-closed" });
    const edit = await pick(sessionId, { participantId: "p1", prizeIds: ["b"], claimToken });
    expect(edit.status).toBe(409);
    const snapshot = await call("GET", `/api/session/${sessionId}/snapshot`, undefined, adminToken);
    expect(await snapshot.json()).toMatchObject({ picks: { a: ["p1"], b: [] } });
  });
});

describe("operator endpoints", () => {
  it("require the admin token", async () => {
    const { sessionId } = await openSession();
    expect((await call("POST", `/api/session/${sessionId}/close`)).status).toBe(401);
    expect((await call("POST", `/api/session/${sessionId}/close`, undefined, "wrong")).status).toBe(
      401,
    );
    expect((await call("GET", `/api/session/${sessionId}/snapshot`)).status).toBe(401);
  });

  it("includes every accepted prize id in the closed snapshot", async () => {
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const prizeId = "__proto__";
    const { sessionId, adminToken } = await clientOpen(fetchApi, {
      ...roster,
      prizes: [
        { id: prizeId, name: "A" },
        { id: "b", name: "B" },
      ],
    });
    await clientSubmit(fetchApi, sessionId, { participantId: "p1", prizeIds: [prizeId] });
    await clientClose(fetchApi, sessionId, adminToken);

    const res = await call("GET", `/api/session/${sessionId}/snapshot`, undefined, adminToken);
    expect(await res.json()).toMatchObject({ picks: { [prizeId]: ["p1"], b: [] } });
  });

  it("refuse a snapshot while open, then return the picks map after close", async () => {
    const { sessionId, adminToken } = await openSession();
    await pick(sessionId, { participantId: "p1", prizeIds: ["a", "b"] });
    await pick(sessionId, { participantId: "p3", prizeIds: ["a"] });
    await pick(sessionId, { participantId: "p2", prizeIds: ["a", "a", "c"] });

    const early = await call("GET", `/api/session/${sessionId}/snapshot`, undefined, adminToken);
    expect(early.status).toBe(409);

    const close = await call("POST", `/api/session/${sessionId}/close`, undefined, adminToken);
    const { closedAt } = (await close.json()) as { closedAt: string };
    expect(Number.isNaN(Date.parse(closedAt))).toBe(false);
    const repeated = await call("POST", `/api/session/${sessionId}/close`, undefined, adminToken);
    expect(await repeated.json()).toEqual({ closedAt });

    const res = await call("GET", `/api/session/${sessionId}/snapshot`, undefined, adminToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      closedAt,
      picks: { a: ["p1", "p2", "p3"], b: ["p1"], c: ["p2"], d: [] },
    });
    expect((await call("GET", `/api/session/${sessionId}`)).status).toBe(200);
  });
});

describe("session deletion", () => {
  it.each([
    ["GET", ""],
    ["GET", "/snapshot"],
    ["PUT", "/pick"],
    ["POST", "/close"],
  ])("returns 404 when deletion overtakes %s /session/:id%s", async (method, tail) => {
    const { sessionId, adminToken } = await openSession();
    const path = `/api/session/${sessionId}`;
    if (method === "GET") {
      await pick(sessionId, { participantId: "p1", prizeIds: ["a"] });
      await call("POST", `${path}/close`, undefined, adminToken);
    }

    // Let another operator delete the session after validation, before the data batch.
    const request = new Request(`http://local${path}${tail}`, {
      method,
      headers: { Authorization: `Bearer ${adminToken}` },
      body: method === "PUT" ? JSON.stringify({ participantId: "p1", prizeIds: ["a"] }) : null,
    });
    const response = await worker.fetch(request, {
      ...env,
      DB: {
        prepare: (sql) => env.DB.prepare(sql),
        async batch(statements) {
          const deleted = await call("DELETE", path, undefined, adminToken);
          expect(deleted.status).toBe(200);
          return env.DB.batch(statements);
        },
      },
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not-found" });
  });

  async function rowCounts(sessionId: string): Promise<number[]> {
    const tables = ["session", "session_participant", "session_prize", "pick"];
    return Promise.all(
      tables.map(async (t) => {
        const col = t === "session" ? "id" : "session_id";
        const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?1`)
          .bind(sessionId)
          .first<{ n: number }>();
        return row!.n;
      }),
    );
  }

  it("refuses deletion without or with a wrong token and keeps the data", async () => {
    const { sessionId } = await openSession();
    await pick(sessionId, { participantId: "p1", prizeIds: ["a"] });
    expect((await call("DELETE", `/api/session/${sessionId}`)).status).toBe(401);
    expect((await call("DELETE", `/api/session/${sessionId}`, undefined, "wrong")).status).toBe(
      401,
    );
    expect(await rowCounts(sessionId)).toEqual([1, 3, 4, 1]);
    expect((await call("GET", `/api/session/${sessionId}`)).status).toBe(200);
  });

  it("removes every row of the session so the pick page 404s, leaving other sessions", async () => {
    const other = await openSession();
    await pick(other.sessionId, { participantId: "p2", prizeIds: ["a"] });
    const { sessionId, adminToken } = await openSession();
    await pick(sessionId, { participantId: "p2", prizeIds: ["b", "c"] });

    const res = await call("DELETE", `/api/session/${sessionId}`, undefined, adminToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(await rowCounts(sessionId)).toEqual([0, 0, 0, 0]);
    expect((await call("GET", `/api/session/${sessionId}`)).status).toBe(404);
    expect((await call("DELETE", `/api/session/${sessionId}`, undefined, adminToken)).status).toBe(
      404,
    );
    const otherPath = `/api/session/${other.sessionId}`;
    const form = await call("GET", otherPath);
    expect(form.status).toBe(200);
    expect(await form.json()).toEqual({ closed: false, ...roster });
    await call("POST", `${otherPath}/close`, undefined, other.adminToken);
    const snapshot = await call("GET", `${otherPath}/snapshot`, undefined, other.adminToken);
    expect(await snapshot.json()).toMatchObject({ picks: { a: ["p2"] } });
  });

  it("recovers a lost open reply and deletes the only copy of the session", async () => {
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const count = () => env.DB.prepare("SELECT COUNT(*) AS n FROM session").first<{ n: number }>();
    const before = await count();
    let original!: Awaited<ReturnType<typeof clientOpen>>;
    await expect(
      clientOpen(async (url, init) => {
        const response = await fetchApi(url, init);
        original = (await response.json()) as typeof original;
        throw new TypeError("lost reply");
      }, roster),
    ).rejects.toMatchObject({ code: "network" });

    const recovered = await clientOpen(fetchApi, structuredClone(roster));
    expect(await count()).toEqual({ n: before!.n + 1 });
    expect(recovered).toEqual(original);
    expect(await clientFetchPick(fetchApi, recovered.sessionId)).toEqual({
      closed: false,
      ...roster,
    });
    await clientDelete(fetchApi, recovered.sessionId, recovered.adminToken);
    expect(await rowCounts(original.sessionId)).toEqual([0, 0, 0, 0]);
    expect(await count()).toEqual(before);

    const next = await clientOpen(fetchApi, roster);
    expect(next.sessionId).not.toBe(original.sessionId);
    expect(next.adminToken).not.toBe(original.adminToken);
    await clientDelete(fetchApi, next.sessionId, next.adminToken);
  });

  it("deletes through src/session.ts and treats an already-deleted session as done", async () => {
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const { sessionId, adminToken } = await clientOpen(fetchApi, roster);
    await expect(clientDelete(fetchApi, sessionId, "wrong")).rejects.toMatchObject({
      code: "unauthorized",
    });
    await clientDelete(fetchApi, sessionId, adminToken);
    await clientDelete(fetchApi, sessionId, adminToken);
    await expect(clientFetchPick(fetchApi, sessionId)).rejects.toMatchObject({ code: "not-found" });
  });
});

describe("operator client round-trip", () => {
  it("opens, closes and pulls through src/session.ts against the real Worker", async () => {
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const { sessionId, adminToken } = await clientOpen(fetchApi, roster);
    await pick(sessionId, { participantId: "p2", prizeIds: ["b", "d"] });

    await expect(clientPull(fetchApi, sessionId, adminToken)).rejects.toMatchObject({
      status: 409,
      code: "session-open",
    });
    await expect(clientClose(fetchApi, sessionId, "wrong")).rejects.toMatchObject({
      code: "unauthorized",
    });
    const { closedAt } = await clientClose(fetchApi, sessionId, adminToken);
    expect(await clientPull(fetchApi, sessionId, adminToken)).toEqual({
      closedAt,
      picks: { a: [], b: ["p2"], c: [], d: ["p2"] },
    });
  });
});

describe("participant client round-trip", () => {
  it("protects the confirmed edit key from older tabs that only sequence requests", async () => {
    const { sessionId, adminToken } = await openSession();
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const initial = { participantId: "p1", prizeIds: ["a"] };
    const { claimToken } = await clientSubmit(fetchApi, sessionId, initial);
    const old = { ...initial, claimStorage: "participant", claimToken, editSequence: 1 };
    expect((await pick(sessionId, old)).status).toBe(200);
    const latest = await clientSubmit(fetchApi, sessionId, {
      ...initial,
      prizeIds: ["b"],
      claimToken,
    });
    const response = await pick(sessionId, {
      ...old,
      prizeIds: ["c"],
      editSequence: (latest.editSequence ?? Date.now()) + 1,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "stale-edit" });
    await clientClose(fetchApi, sessionId, adminToken);
    expect((await clientPull(fetchApi, sessionId, adminToken)).picks.b).toEqual(["p1"]);
  });
  it("lets the participant retry when the first successful reply is lost", async () => {
    const { sessionId, adminToken } = await openSession();
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const submission = { participantId: "p1", prizeIds: ["a"] };
    const loseReply = async (url: string, init?: RequestInit) => {
      const response = await fetchApi(url, init);
      if (response.ok) throw new TypeError("connection dropped");
      return response;
    };
    await expect(clientSubmit(loseReply, sessionId, submission)).rejects.toMatchObject({
      code: "network",
    });

    const { claimToken } = await clientSubmit(fetchApi, sessionId, submission);
    const edit = { ...submission, claimToken, prizeIds: ["b"] };
    await expect(clientSubmit(loseReply, sessionId, edit)).rejects.toMatchObject({
      code: "network",
    });
    await clientSubmit(fetchApi, sessionId, edit);
    await clientClose(fetchApi, sessionId, adminToken);
    expect((await clientPull(fetchApi, sessionId, adminToken)).picks).toEqual({
      a: [],
      b: ["p1"],
      c: [],
      d: [],
    });
  });

  it("keeps the confirmed retry when a disconnected first PUT arrives last", async () => {
    const { sessionId, adminToken } = await openSession();
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const delayed: Request[] = [];
    const disconnect = async (url: string, init?: RequestInit) => {
      delayed.push(new Request(`http://local${url}`, init));
      throw new TypeError("connection dropped");
    };
    for (const prize of ["a", "b"]) {
      await expect(
        clientSubmit(disconnect, sessionId, { participantId: "p1", prizeIds: [prize] }),
      ).rejects.toMatchObject({ code: "network" });
    }
    await clientSubmit(fetchApi, sessionId, { participantId: "p1", prizeIds: ["c"] });
    for (const request of delayed) await worker.fetch(request, env);

    await clientClose(fetchApi, sessionId, adminToken);
    expect((await clientPull(fetchApi, sessionId, adminToken)).picks).toEqual({
      a: [],
      b: [],
      c: ["p1"],
      d: [],
    });
  });

  it("keeps a confirmed edit when an earlier edit arrives last", async () => {
    const { sessionId, adminToken } = await openSession();
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const first = { participantId: "p1", prizeIds: ["a"] };
    const { claimToken } = await clientSubmit(fetchApi, sessionId, first);
    const edit = { ...first, claimToken, prizeIds: ["b"] };
    let delayed!: Request;
    await expect(
      clientSubmit(
        async (url, init) => {
          delayed = new Request(`http://local${url}`, init);
          throw new TypeError("connection dropped");
        },
        sessionId,
        edit,
      ),
    ).rejects.toMatchObject({ code: "network" });

    await clientSubmit(fetchApi, sessionId, { ...edit, prizeIds: ["c"] });
    const late = await worker.fetch(delayed, env);
    await clientClose(fetchApi, sessionId, adminToken);
    expect((await clientPull(fetchApi, sessionId, adminToken)).picks).toEqual({
      a: [],
      b: [],
      c: ["p1"],
      d: [],
    });
    expect(late.status).toBe(409);
  });

  it("accepts unsequenced participant edits until a sequenced edit upgrades the claim", async () => {
    const { sessionId } = await openSession();
    const old = {
      participantId: "p1",
      prizeIds: ["a"],
      claimStorage: "participant",
      initialClaimToken: "t",
    };
    expect((await pick(sessionId, old)).status).toBe(200);
    expect(await (await pick(sessionId, old)).json()).toEqual({ error: "claim-exists" });
    const edit = {
      participantId: "p1",
      claimStorage: "participant",
      claimToken: "t",
      prizeIds: ["b"],
    };
    expect((await pick(sessionId, edit)).status).toBe(200);
    const ordered = { ...edit, prizeIds: ["c"], editSequence: 9 };
    expect((await pick(sessionId, ordered)).status).toBe(200);
    expect((await pick(sessionId, edit)).status).toBe(409);
    expect((await pick(sessionId, { ...ordered, prizeIds: ["b"] })).status).toBe(409);
    expect((await pick(sessionId, { ...ordered, editSequence: 10 })).status).toBe(200);
    expect((await pick(sessionId, { ...ordered, editSequence: 11, claimToken: "x" })).status).toBe(
      403,
    );
    expect((await pick(sessionId, { ...ordered, editSequence: 11.5 })).status).toBe(400);
  });

  it("acknowledges only an identical replay of the latest edit while open", async () => {
    const { sessionId, adminToken } = await openSession();
    const first = await pick(sessionId, { participantId: "p1", prizeIds: ["a"] });
    const { claimToken } = (await first.json()) as { claimToken: string };
    const edit = {
      participantId: "p1",
      claimStorage: "participant",
      claimToken,
      prizeIds: ["b", "c"],
      editSequence: 9,
    };
    expect((await pick(sessionId, edit)).status).toBe(200);
    const replay = await pick(sessionId, edit);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ claimToken });
    expect((await pick(sessionId, { ...edit, claimToken: "wrong" })).status).toBe(403);

    for (const change of [{ prizeIds: ["b"] }, { prizeIds: ["b", "d"] }, { editSequence: 8 }]) {
      const conflict = await pick(sessionId, { ...edit, ...change });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ error: "stale-edit" });
    }

    const path = `/api/session/${sessionId}`;
    await call("POST", `${path}/close`, undefined, adminToken);
    const closed = await pick(sessionId, edit);
    expect(closed.status).toBe(409);
    expect(await closed.json()).toEqual({ error: "session-closed" });
    const snapshot = await call("GET", `${path}/snapshot`, undefined, adminToken);
    expect(await snapshot.json()).toMatchObject({ picks: { a: [], b: ["p1"], c: ["p1"], d: [] } });
  });

  it("rejects old-tab overwrites only after that participant switches to individual storage", async () => {
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const { sessionId, adminToken } = await openSession();
    const legacy = async (participantId: string) => {
      const first = await pick(sessionId, { participantId, prizeIds: ["a"] });
      const { claimToken } = (await first.json()) as { claimToken: string };
      return { participantId, claimToken };
    };
    const alice = await legacy("p1");
    const bob = await legacy("p2");
    expect((await pick(sessionId, { ...alice, prizeIds: ["b"] })).status).toBe(200);

    const edit = await clientSubmit(fetchApi, sessionId, { ...alice, prizeIds: ["c"] });
    expect(edit.claimToken).toBe(alice.claimToken);
    for (const prize of ["b", "d"]) {
      const stale = await pick(sessionId, { ...alice, prizeIds: [prize] });
      expect(stale.status).toBe(403);
      expect(await stale.json()).toEqual({ error: "bad-claim" });
    }
    expect((await pick(sessionId, { ...bob, prizeIds: ["d"] })).status).toBe(200);

    await clientClose(fetchApi, sessionId, adminToken);
    expect((await clientPull(fetchApi, sessionId, adminToken)).picks).toEqual({
      a: [],
      b: [],
      c: ["p1"],
      d: ["p2"],
    });
  });

  it("loads, submits, edits with the claim token, and is refused after close", async () => {
    const fetchApi = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(`http://local${url}`, init), env);
    const { sessionId, adminToken } = await openSession();

    expect(await clientFetchPick(fetchApi, sessionId)).toEqual({ closed: false, ...roster });
    const { claimToken } = await clientSubmit(fetchApi, sessionId, {
      participantId: "p1",
      prizeIds: ["a", "b"],
    });
    await expect(
      clientSubmit(fetchApi, sessionId, { participantId: "p1", prizeIds: ["c"] }),
    ).rejects.toMatchObject({ code: "already-submitted" });
    expect(
      await clientSubmit(fetchApi, sessionId, { participantId: "p1", prizeIds: ["c"], claimToken }),
    ).toEqual({ claimToken, editSequence: expect.any(Number) });

    await call("POST", `/api/session/${sessionId}/close`, undefined, adminToken);
    expect((await clientFetchPick(fetchApi, sessionId)).closed).toBe(true);
    await expect(
      clientSubmit(fetchApi, sessionId, { participantId: "p1", prizeIds: ["d"], claimToken }),
    ).rejects.toMatchObject({ status: 409, code: "session-closed" });
    await expect(clientFetchPick(fetchApi, "nope")).rejects.toMatchObject({ code: "not-found" });
  });
});

describe("routing", () => {
  it("passes non-API paths to assets and 404s unknown API paths", async () => {
    expect(await (await call("GET", "/")).text()).toBe("asset");
    expect((await call("GET", "/api/unknown")).status).toBe(404);
    expect((await call("PATCH", "/api/session/x")).status).toBe(405);
    expect((await call("DELETE", "/api/session")).status).toBe(405);
  });
});
