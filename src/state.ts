import type {
  DrawMethod,
  DrawMode,
  DrawRecord,
  Participant,
  PicksMap,
  Prize,
  SessionRef,
  Settings,
} from "./types.js";

export interface AppState {
  participants: Participant[];
  prizes: Prize[];
  settings: Settings;
  records: DrawRecord[];
  /** Preference snapshot pulled from the session; empty in `"all"` mode. */
  picks: PicksMap;
  /**
   * True while `picks` are still those of an earlier session than `session`, kept only for a
   * draw that is running. A reload must not pair the two, so {@link saveState} leaves them out.
   */
  picksExpired?: boolean;
  /** Open/closed preference session, or null when none was opened. */
  session: SessionRef | null;
}

const KEY = "club-draw:v1";
/**
 * One entry per session handle, see {@link saveState}; a delete-only one may be here alone
 * ({@link saveLeftHandle}).
 */
const HANDLE_PREFIX = "club-draw:left:";
/** One empty mark per session that the server deleted, see {@link forgetDeleted}. */
const DELETED_PREFIX = "club-draw:deleted:";

/**
 * Spin duration bounds (ms) — the single source for the clamp in {@link loadState},
 * the settings-input handler, and the `#s-spin` min/max attributes, which `main.ts`
 * sets at boot. `index.html` carries no bound literals; do not re-add them.
 */
export const SPIN_MS_MIN = 1000;
export const SPIN_MS_MAX = 20000;

export const DEFAULT_SETTINGS: Settings = {
  spinMs: 5000,
  sound: true,
  mode: "all",
  method: "wheel",
};

/** Clamp an arbitrary spin duration (ms) into the supported range. NaN → default. */
export function clampSpinMs(ms: number): number {
  return clampInt(ms, SPIN_MS_MIN, SPIN_MS_MAX, DEFAULT_SETTINGS.spinMs);
}

/**
 * Clamp an operator-entered carry-over to a non-negative integer.
 *
 * A negative value would invert `slotsFor` (max(1, base − wins)) and raise the
 * participant's odds instead of lowering them; NaN would poison the wheel layout.
 * Single source for every way a count gets in: the add form, the inline editor, roster
 * CSV, backup restore and the persisted payload.
 */
export function normalizeWins(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
}

/**
 * Set one participant's carry-over total, returning a NEW array (input untouched).
 * The value is operator-entered, so it is normalized here rather than at the call
 * site. An unknown id, or a value that normalizes to the current one, returns the
 * original array — callers can skip a persist on identity.
 */
export function setParticipantWins(
  participants: readonly Participant[],
  id: string,
  wins: number,
): Participant[] {
  const next = normalizeWins(wins);
  const target = participants.find((p) => p.id === id);
  if (!target || target.cumulativeWins === next) return participants as Participant[];
  return participants.map((p) => (p.id === id ? { ...p, cumulativeWins: next } : p));
}

export function defaultState(): AppState {
  return {
    participants: [],
    prizes: [],
    settings: { ...DEFAULT_SETTINGS },
    records: [],
    picks: {},
    session: null,
  };
}

/** Coerce a persisted mode string; anything unrecognized degrades to the original behaviour. */
function readMode(v: unknown): DrawMode {
  return v === "preference" ? "preference" : "all";
}

/** Coerce a persisted draw method; anything unrecognized degrades to the wheel. */
function readMethod(v: unknown): DrawMethod {
  return v === "ladder" ? "ladder" : "wheel";
}

/**
 * Sanitize a persisted or freshly pulled picks payload into a {@link PicksMap}.
 *
 * The map is a pulled snapshot, not operator-typed, so it is normalized rather than
 * trusted: a non-object payload yields `{}`, a non-array entry is dropped entirely,
 * and within an entry only strings survive, deduplicated. A malformed entry must not
 * be able to widen or narrow a prize's candidate pool by accident.
 */
export function readPicks(v: unknown): PicksMap {
  if (!isObj(v) || Array.isArray(v)) return {};
  const out: Record<string, string[]> = Object.create(null);
  for (const [prizeId, ids] of Object.entries(v)) {
    if (!Array.isArray(ids)) continue;
    out[prizeId] = [...new Set(ids.filter((id): id is string => typeof id === "string"))];
  }
  return out;
}

/** Read a persisted session handle; an entry without an id is unusable and becomes null. */
function readSession(v: unknown): SessionRef | null {
  if (!isObj(v)) return null;
  const id = typeof v.id === "string" ? v.id : "";
  if (id === "") return null;
  return {
    id,
    adminToken: typeof v.adminToken === "string" ? v.adminToken : "",
    closedAt: typeof v.closedAt === "string" ? v.closedAt : null,
    ...(v.deleteOnly === true ? { deleteOnly: true } : {}),
  };
}

/** Stable id generator (crypto.randomUUID with a fallback). */
export function uid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `id-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/**
 * Load persisted state, tolerating partial / legacy / corrupt payloads.
 *
 * A legacy `baseSlots` key may exist in older `club-draw:v1` JSON; it is
 * intentionally ignored (no migration). Base slots are always recomputed from
 * the live roster via `effectiveBaseSlots`, never persisted.
 */
export function loadState(): AppState {
  const state = readState();
  // One session is shown at a time; the other handles wait until the slot is free.
  if (!state.session) adoptHandle(state);
  return state;
}

// Deletion removes the token, but the offline snapshot still belongs to one session.
// Key it by the live pool: reset, restore and a new session all replace that object.
// A stale tab can then save the snapshot without changing an ongoing draw.
// null marks a stale pool whose fallback expired before the next snapshot was available.
const offline = new WeakMap<PicksMap, { id: string; picks: PicksMap } | null>();

function storedRound(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const data: unknown = JSON.parse(raw);
    return isObj(data) && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function readState(raw?: string | null): AppState {
  const base = defaultState();
  try {
    if (raw === undefined) raw = localStorage.getItem(KEY);
    const data = storedRound(raw);
    if (!data) return base;

    const participants = Array.isArray(data.participants)
      ? (data.participants as unknown[]).filter(isObj).map((p) => ({
          id: String(p.id ?? uid()),
          name: String(p.name ?? ""),
          cumulativeWins: normalizeWins(Number(p.cumulativeWins)),
          excluded: Boolean(p.excluded),
        }))
      : [];
    const prizes = Array.isArray(data.prizes)
      ? (data.prizes as unknown[]).filter(isObj).map((p) => ({
          id: String(p.id ?? uid()),
          name: String(p.name ?? ""),
          drawn: Boolean(p.drawn),
          winnerId: p.winnerId ? String(p.winnerId) : undefined,
        }))
      : [];
    const settings: Settings = {
      spinMs: clampSpinMs(Number((data.settings as Settings)?.spinMs)),
      sound: (data.settings as Settings)?.sound ?? DEFAULT_SETTINGS.sound,
      mode: readMode((data.settings as Settings)?.mode),
      method: readMethod((data.settings as Settings)?.method),
    };
    const records = Array.isArray(data.records)
      ? (data.records as unknown[]).filter(isObj).map((r) => ({
          prize: String(r.prize ?? ""),
          winner: String(r.winner ?? ""),
          winnerId: r.winnerId ? String(r.winnerId) : undefined,
          at: String(r.at ?? ""),
        }))
      : [];

    const picks = readPicks(data.picks);
    if (typeof data.offlineSessionId === "string") {
      offline.set(picks, { id: data.offlineSessionId, picks });
    }
    const state = {
      participants,
      prizes,
      settings,
      records,
      picks,
      session: liveSession(readSession(data.session)),
    };
    if (raw) savedRounds.set(state, { raw, retry: false });
    return state;
  } catch {
    return base;
  }
}

function clampInt(v: number, lo: number, hi: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

// Retry only from this tab's own last load or save. Another tab may have advanced
// the round either before or after the failed write.
const savedRounds = new WeakMap<AppState, { raw: string; retry: boolean }>();

/**
 * Save one changed setting or the whole state of this tab. Every tab overwrites
 * the same entry, so a session handle, the only copy of its operator token, also gets a key
 * of its own: this tab's one, and one that is found in the entry. A handle that is meant to
 * go is dropped with {@link dropHandle} before the save, and one whose session the server
 * deleted is never stored.
 */
export function saveState(state: AppState, setting?: keyof Settings): boolean {
  try {
    const raw = localStorage.getItem(KEY);
    const saved = savedRounds.get(state);
    const currentSave = saved?.raw === raw ? saved : undefined;
    if (setting && !currentSave?.retry) {
      // A settings edit must not roll back another tab's draw or offline snapshot.
      const latest = storedRound(raw);
      if (latest) {
        const settings = isObj(latest.settings) ? latest.settings : {};
        latest.settings = { ...settings, [setting]: state.settings[setting] };
        const updated = JSON.stringify(latest);
        localStorage.setItem(KEY, updated);
        if (currentSave) currentSave.raw = updated;
        return true;
      }
      // No usable round to patch. Recover this tab's data with a full save.
    }
    if (currentSave) currentSave.retry = true;
    const stored = readState(raw);
    // One try for all writes: when a handle has no room, the entry must not be overwritten.
    if (stored.session && stored.session.id !== state.session?.id) writeRound(stored);
    const { picksExpired, ...kept } = state;
    const current: AppState = {
      ...kept,
      session: state.session && borrowed.has(state.session) ? null : liveSession(state.session),
    };
    if (picksExpired) current.picks = {};
    writeRound(current);
    if (!current.session && state.session && !state.session.deleteOnly) {
      // A save can beat the storage event announcing another tab's deletion.
      rememberOffline(current.picks, state.session.id, stored);
    }
    const snapshot = offlineSnapshot(current, stored);
    if (snapshot) current.picks = snapshot.picks;
    const updated = JSON.stringify({ ...current, offlineSessionId: snapshot?.id });
    localStorage.setItem(KEY, updated);
    savedRounds.set(state, { raw: updated, retry: false });
    return true;
  } catch {
    // storage full / unavailable — non-fatal for an in-memory session.
    return false;
  }
}

// A pool recovered from another tab is only a fallback. Once that roster has
// moved on, keep its new offline snapshot (if any), or leave the pool empty so
// loadState can adopt the new session. An unrelated roster can displace this
// entry without ending our round.
function offlineSnapshot(current: AppState, stored: AppState) {
  const snapshot = offline.get(current.picks);
  if (snapshot === undefined || snapshot?.picks === current.picks) return snapshot;
  const previous = offline.get(stored.picks);
  if (previous?.id === snapshot?.id) return snapshot;
  const players = current.participants.map((p) => p.id);
  const prizes = current.prizes.map((z) => z.id);
  if (!sharesId(players, stored.participants) || !sharesId(prizes, stored.prizes)) return snapshot;
  offline.set(current.picks, previous ?? null);
  return previous;
}

/** A handle under its own key, with what is needed to show it beside a roster again. */
type StoredHandle = SessionRef & {
  participantIds?: string[];
  prizeIds?: string[];
  picks?: PicksMap;
};

function writeHandle(handle: StoredHandle): void {
  localStorage.setItem(HANDLE_PREFIX + handle.id, JSON.stringify(handle));
}

// Both callers pass detached copies. A stale tab can save settings after another tab
// closed this session or pulled its immutable snapshot. Keep that progress in both
// storage entries without changing the pool of a draw underway in the saving tab.
function writeRound(round: AppState): void {
  const { participants, prizes } = round;
  if (!round.session) return;
  const { session } = round;
  if (!session.deleteOnly && Object.keys(round.picks).length === 0) {
    const saved = readHandle(HANDLE_PREFIX + session.id);
    if (saved?.id === session.id && saved.closedAt !== null && !saved.deleteOnly) {
      round.session = { ...session, closedAt: saved.closedAt };
      round.picks = readPicks(saved.picks);
    }
  }
  writeHandle({
    ...round.session,
    participantIds: participants.map((p) => p.id),
    prizeIds: prizes.map((z) => z.id),
    picks: round.picks,
  });
}

/** Save a handle that is kept only to delete its session, without touching {@link KEY}. */
export function saveLeftHandle(session: SessionRef): void {
  try {
    if (liveSession(session)) writeHandle(session);
  } catch {
    // storage full / unavailable — the handle stays in memory, see saveState.
  }
}

/**
 * Forget a handle that the operator dropped with a reset or restore. The roster entry is
 * written only when it holds this handle too; another tab's session stays there. A tab that
 * still runs this session stores it again; for a deleted one see {@link forgetDeleted}.
 */
export function dropHandle(session: SessionRef, owner?: AppState): void {
  try {
    localStorage.removeItem(HANDLE_PREFIX + session.id);
    const stored = readState();
    if (stored.session?.id !== session.id) return;
    const offlineSessionId = stored.session.deleteOnly ? offline.get(stored.picks)?.id : session.id;
    const updated = JSON.stringify({ ...stored, session: null, offlineSessionId });
    localStorage.setItem(KEY, updated);
    // The reset or restore will save next. Advance only the tab that made this write.
    const saved = owner && savedRounds.get(owner);
    if (saved && saved.raw === savedRounds.get(stored)?.raw) saved.raw = updated;
  } catch {
    // storage unavailable — nothing was stored either.
  }
}

/**
 * Forget a handle whose session the server deleted, in every tab: the mark makes each older
 * copy, in the memory of another tab or stored by it, count as no session. Marks stay, since
 * no tab can tell when the last copy is gone; ids are never reused.
 */
export function forgetDeleted(session: SessionRef, owner?: AppState): void {
  dropHandle(session, owner); // first: it frees the room for the mark
  try {
    localStorage.setItem(DELETED_PREFIX + session.id, "");
  } catch {
    // storage unavailable — another tab can still delete its copy, the server answers 404.
  }
}

/** The handle, or null when the server deleted its session. */
function liveSession(session: SessionRef | null): SessionRef | null {
  if (!session) return null;
  return localStorage.getItem(DELETED_PREFIX + session.id) === null ? session : null;
}

/**
 * Free the session slot when another tab deleted this session; true when it did. Pulled
 * picks stay, as after a delete in this tab.
 */
export function dropDeletedSession(state: AppState): boolean {
  try {
    if (!state.session || liveSession(state.session)) return false;
  } catch {
    return false; // storage unavailable — no other tab to hear from.
  }
  detachDeletedSession(state, state.session);
  return true;
}

// The deleting tab can still read the per-session key. Other tabs see only
// the detached snapshot in the roster entry, possibly for a different session.
function rememberOffline(picks: PicksMap, id: string, stored?: AppState): void {
  if (offline.has(picks)) return;
  const snapshot = { id, picks };
  offline.set(picks, snapshot);
  if (Object.keys(picks).length > 0) return;
  try {
    const saved = readHandle(HANDLE_PREFIX + id);
    if (saved?.id === id && !saved.deleteOnly) {
      snapshot.picks = readPicks(saved.picks);
      return;
    }
    const previous = offline.get((stored ?? readState()).picks);
    if (previous?.id === id) snapshot.picks = previous.picks;
  } catch {
    // Storage unavailable: keep the tab's own pool.
  }
}

/** Drop the token without replacing the pool used by a running draw. */
export function detachDeletedSession(state: AppState, session: SessionRef): void {
  if (!session.deleteOnly) rememberOffline(state.picks, session.id);
  state.session = null;
}

// A restriction for this roster only. Never serialize this view in either storage entry.
const borrowed = new WeakSet<SessionRef>();

function readHandle(key: string): StoredHandle | null {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  let data: StoredHandle | null;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const session = liveSession(readSession(data));
  return session ? { ...data, ...session } : null;
}

function storedHandles(): StoredHandle[] {
  const handles: StoredHandle[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(HANDLE_PREFIX)) continue;
      const handle = readHandle(key);
      if (handle) handles.push(handle);
    }
  } catch {
    // storage unavailable — no handle to offer.
  }
  return handles;
}

/** A stored delete-only handle, or null when no names of a dropped round are on the server. */
export function nextLeftHandle(): SessionRef | null {
  const left = storedHandles().find((h) => h.deleteOnly);
  return left ? { ...toRef(left), deleteOnly: true } : null;
}

/** Whether a session of another tab is stored; ask only while this tab has none. */
export function hasDisplacedSession(): boolean {
  return storedHandles().some((h) => !h.deleteOnly);
}

/**
 * Fill the free session slot after a load. A displaced session of this roster comes first,
 * together with its own picks. While the saved round still has picks of a deleted session it
 * waits: the pools must never be those of another session than the one shown. For another
 * roster its picks would match nothing and every prize would silently fall back, so there it
 * can only be deleted.
 */
function adoptHandle(state: AppState): void {
  const isOwn = (h: StoredHandle) =>
    !h.deleteOnly &&
    sharesId(h.participantIds ?? [], state.participants) &&
    sharesId(h.prizeIds ?? [], state.prizes);
  const handles = storedHandles();
  const own = handles.find(isOwn);
  if (own && Object.keys(state.picks).length === 0) {
    state.session = toRef(own);
    state.picks = readPicks(own.picks);
    return;
  }
  const other = handles.find((h) => !isOwn(h));
  if (other) {
    state.session = { ...toRef(other), deleteOnly: true };
    if (!other.deleteOnly) borrowed.add(state.session);
  }
}

function toRef({ id, adminToken, closedAt, deleteOnly }: StoredHandle): SessionRef {
  return { id, adminToken, closedAt, ...(deleteOnly ? { deleteOnly } : {}) };
}

/** Whether any of the ids a session was opened with is still in the local list. */
export function sharesId(sent: readonly string[], local: readonly { id: string }[]): boolean {
  return local.some((e) => sent.includes(e.id));
}

/**
 * Whether a participant may be removed from the roster.
 *
 * A session winner must stay: `state.records` and the CSV export are the audit
 * trail for a draw that already happened on stage, and `prize.winnerId` points at
 * this id — deleting them leaves a dangling reference that silently drops the
 * winner badge from the prize list. Both signals are checked because they can
 * diverge: `excluded` alone is the live-session flag, while a drawn prize keeps
 * the reference even if the flag were cleared. Session reset clears both, which is
 * the supported way to make a winner deletable again.
 */
export function canDeleteParticipant(
  state: { participants: readonly Participant[]; prizes: readonly Prize[] },
  id: string,
): boolean {
  const target = state.participants.find((p) => p.id === id);
  if (target?.excluded) return false;
  return !state.prizes.some((z) => z.winnerId === id);
}

/**
 * Drop what belongs to the round that ends with a reset or restore. A stale session or
 * snapshot would keep feeding its picks into the next round. `records` must be a new
 * array, not an emptied one: session-flow.ts detects a round change by it.
 */
function endRound(state: AppState): void {
  state.records = [];
  state.picks = {};
  state.session = null;
}

/**
 * Clear per-session draw results in place: winners return to the wheel, prizes
 * become undrawn, records empty. Roster, prizes, carry-over, and settings stay.
 */
export function resetSessionState(state: AppState): void {
  for (const p of state.participants) p.excluded = false;
  for (const z of state.prizes) {
    z.drawn = false;
    z.winnerId = undefined;
  }
  endRound(state);
}

/**
 * Replace roster and prizes from a backup in place, issuing fresh ids. Picks and the
 * session handle are keyed by the old ids, so they are cleared rather than left to
 * silently match nothing (which degrades preference mode to the all-prizes fallback).
 */
export function applyBackupData(
  state: AppState,
  data: {
    participants: readonly { name: string; cumulativeWins: number }[];
    prizes: readonly { name: string }[];
  },
): void {
  state.participants = data.participants.map((p) => makeParticipant(p.name, p.cumulativeWins));
  state.prizes = data.prizes.map((z) => makePrize(z.name));
  endRound(state);
}

/**
 * Apply one resolved draw in place: the winner leaves the pool (`excluded`), the prize
 * is marked drawn with its back-reference, and a record is appended. Shared by the
 * wheel and the ladder so both leave the same audit trail. `cumulativeWins` is never
 * touched — carry-over is operator-entered history. Returns false (and changes
 * nothing) when either id is unknown.
 */
export function recordWin(state: AppState, winnerId: string, prizeId: string, at: string): boolean {
  const winner = state.participants.find((p) => p.id === winnerId);
  const prize = state.prizes.find((p) => p.id === prizeId);
  if (!winner || !prize) return false;
  winner.excluded = true;
  prize.drawn = true;
  prize.winnerId = winner.id;
  state.records.push({ prize: prize.name, winner: winner.name, winnerId: winner.id, at });
  return true;
}

export function makeParticipant(name: string, cumulativeWins = 0): Participant {
  return { id: uid(), name, cumulativeWins, excluded: false };
}

export function makePrize(name: string): Prize {
  return { id: uid(), name };
}
