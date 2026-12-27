import { UNPAIRED_SURROGATE } from "./entries.js";
import { normalizeWins } from "./state.js";
import type { DrawRecord, Participant, Prize } from "./types.js";

// ── Backup / Restore ──────────────────────────────────────────────────────────

/** Participants+prizes snapshot for backup/restore. No ids, session state, or settings. */
export interface BackupData {
  participants: { name: string; cumulativeWins: number }[];
  prizes: { name: string }[];
}

/**
 * Encode participants + prizes to a single-line base64 token.
 * ids, excluded, drawn, winnerId intentionally omitted — restore uses fresh ids.
 * UTF-8 encoded before base64 so Korean/non-Latin names survive btoa().
 */
export function encodeBackup(state: {
  participants: readonly Participant[];
  prizes: readonly Prize[];
}): string {
  if ([...state.participants, ...state.prizes].some(({ name }) => UNPAIRED_SURROGATE.test(name))) {
    throw new Error("invalid text in backup");
  }
  const payload: BackupData = {
    participants: state.participants.map(({ name, cumulativeWins }) => ({ name, cumulativeWins })),
    prizes: state.prizes.map(({ name }) => ({ name })),
  };
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  // Array.from mapper avoids O(n²) string concatenation and spread-induced stack overflow
  const latin1 = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  return btoa(latin1);
}

function backupName(value: unknown): string {
  const name = String(value ?? "").trim();
  if (UNPAIRED_SURROGATE.test(name)) throw new Error("invalid text in backup");
  return name;
}

/**
 * Decode a base64 backup token to BackupData.
 * Throws on any malformed input — callers must try/catch.
 * Trims surrounding whitespace to tolerate paste artefacts.
 */
export function decodeBackup(token: string): BackupData {
  const trimmed = token.trim();
  if (trimmed === "") throw new Error("empty backup token");
  const latin1 = atob(trimmed); // throws on invalid base64
  const bytes = new Uint8Array(latin1.length);
  for (let i = 0; i < latin1.length; i++) bytes[i] = latin1.charCodeAt(i);
  const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const data = JSON.parse(json) as unknown; // throws on invalid JSON
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("backup root must be an object");
  }
  const { participants = [], prizes = [] } = data as Record<string, unknown>;
  if (!Array.isArray(participants) || !Array.isArray(prizes)) {
    throw new Error("backup participants and prizes must be arrays");
  }
  return {
    participants: participants
      .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
      .map((p) => ({
        name: backupName(p.name),
        cumulativeWins: normalizeWins(Number(p.cumulativeWins)),
      }))
      .filter((p) => p.name !== ""),
    prizes: prizes
      .filter((z): z is Record<string, unknown> => typeof z === "object" && z !== null)
      .map((z) => ({ name: backupName(z.name) }))
      .filter((z) => z.name !== ""),
  };
}

/**
 * Generate a date-stamped backup filename: club-draw-backup-YYYY-MM-DD.txt.
 * Uses local date parts so the name matches the operator's calendar.
 */
export function backupFilename(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `club-draw-backup-${y}-${m}-${d}.txt`;
}

/** Parsed roster row before it becomes a full Participant (no id yet). */
export interface RosterRow {
  name: string;
  cumulativeWins: number;
}

/** Leading characters Excel/Sheets treat as a formula — neutralized on export. */
const FORMULA_LEAD = /^[=+\-@\t\r]/;

/**
 * A name with apostrophes of its own in front of a formula sign (`'+Kim`) looks like a
 * guarded one, so every export guards it too. A roster that holds such a name says so in a
 * third header column, which stays empty in the rows. Without that mark, a pasted roster or an
 * earlier export reads as before.
 */
const OWN_APOSTROPHE_LEAD = /^'+[=+\-@\t\r]/;
const APOSTROPHES_GUARDED = "apostrophes-guarded";

/**
 * A quoted field from its opening quote on. One that spans lines must end where the field
 * ends: otherwise its last quote belongs to a later name, and the lines between are people.
 */
const QUOTED =
  /"(?:([^"\r\n]*(?:""[^"\r\n]*)*)"(?!")|([^"]*(?:""[^"]*)*)"(?=[^\S\r\n]*(?:[,\r\n]|$)))/y;

/**
 * Parse CSV text into rows of fields. RFC-4180-ish: double-quoted fields may
 * contain commas, quotes (escaped as `""`) and newlines; unquoted newlines end
 * a record. A quote opens such a field only at its start (spaces before it are
 * allowed); a later one, as in `Kim "Ace" Lee`, is a part of the text, and so is
 * one that {@link QUOTED} finds no end for, as in a pasted `"Kim`. Handling
 * quoted newlines here (vs. naive line-splitting) keeps the export → import
 * roundtrip lossless for any field content.
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    QUOTED.lastIndex = i;
    const quoted = c === '"' && field.trim() === "" ? QUOTED.exec(text) : null;
    if (quoted) {
      field += (quoted[1] ?? quoted[2] ?? "").replaceAll('""', '"');
      i = QUOTED.lastIndex;
    } else if (c === ",") {
      row.push(field);
      field = "";
      i++;
    } else if (c === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else {
      field += c;
      i++;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
}

/** Quote a CSV field if it contains a comma, quote, or newline. */
function csvField(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** Neutralize CSV formula injection, then quote. The guard is reversed by {@link unguard}. */
function guardField(value: string): string {
  const guarded = FORMULA_LEAD.test(value) || OWN_APOSTROPHE_LEAD.test(value);
  return csvField(guarded ? `'${value}` : value);
}

/**
 * Reverse the export guard: drop a leading apostrophe only when it shields a formula
 * char, or, in a marked roster, a name that {@link OWN_APOSTROPHE_LEAD} matches.
 */
function unguard(value: string, apostrophesGuarded: boolean): string {
  if (value[0] !== "'") return value;
  const rest = value.slice(1);
  const guarded = FORMULA_LEAD.test(rest) || (apostrophesGuarded && OWN_APOSTROPHE_LEAD.test(rest));
  return guarded ? rest : value;
}

/** A `name` record is a header unless its second field is a count: then it is a person. */
function isHeaderRow(name: string, wins: string): boolean {
  return /^name$/i.test(name) && (wins === "" || Number.isNaN(Number(wins)));
}

/**
 * Parse a pasted roster or imported CSV into rows.
 *
 * Accepts one entry per record as `name` or `name,cumulativeWins`. Blank records
 * are skipped; a `name[,...]` header on the first non-blank record is ignored, but `name,3` is
 * a person. Missing/non-numeric/negative cumulative values default to 0. A formula-guard
 * apostrophe (see export) is reversed.
 */
export function parseRoster(text: string): RosterRow[] {
  const rows: RosterRow[] = [];
  let first = true;
  let apostrophesGuarded = false;
  for (const fields of parseCsv(text)) {
    const rawName = (fields[0] ?? "").trim();
    const rawWins = (fields[1] ?? "").trim();
    if (rawName === "" && rawWins === "") continue; // blank record
    const isHeader = first && isHeaderRow(rawName, rawWins);
    first = false;
    if (isHeader) {
      apostrophesGuarded = fields[2]?.trim() === APOSTROPHES_GUARDED;
      continue;
    }
    const name = unguard(rawName, apostrophesGuarded).trim();
    if (name === "") continue;
    rows.push({ name, cumulativeWins: normalizeWins(Number(rawWins)) });
  }
  return rows;
}

/** {@link splitDuplicateRows} result: rows safe to append, and the names that collided. */
export interface RosterSplit {
  fresh: RosterRow[];
  duplicates: string[];
}

/**
 * Split parsed roster rows into the ones that introduce a new name and the ones
 * whose name is already taken — by the live roster, or by an earlier row in the
 * same batch (a CSV can repeat a name on its own).
 *
 * Names are matched exactly as parsed (already trimmed); no case or whitespace
 * folding, so a deliberate "Kim"/"kim" pair still imports. Order is preserved in
 * both lists and `duplicates` is de-duplicated for display.
 */
export function splitDuplicateRows(
  existing: readonly Participant[],
  rows: readonly RosterRow[],
): RosterSplit {
  const seen = new Set(existing.map((p) => p.name));
  const fresh: RosterRow[] = [];
  const duplicates: string[] = [];
  for (const row of rows) {
    if (seen.has(row.name)) {
      if (!duplicates.includes(row.name)) duplicates.push(row.name);
      continue;
    }
    seen.add(row.name);
    fresh.push(row);
  }
  return { fresh, duplicates };
}

/** Serialize participants to CSV with a header row (formula-guarded, roundtrip-safe). */
export function participantsToCSV(participants: readonly Participant[]): string {
  const marked = participants.some((p) => OWN_APOSTROPHE_LEAD.test(p.name));
  const lines = [`name,cumulativeWins${marked ? `,${APOSTROPHES_GUARDED}` : ""}`];
  for (const p of participants) {
    lines.push(`${guardField(p.name)},${Math.max(0, p.cumulativeWins)}${marked ? "," : ""}`);
  }
  return lines.join("\n");
}

/**
 * Merge this session's wins into each participant's carry-over total — returns a
 * NEW array, input untouched. Wins match a participant by stable id (falling back
 * to exact name for legacy records lacking winnerId), so duplicate display names
 * each get only their own wins. Used to produce the next-round roster for display;
 * never persisted (the cumulative invariant: it stays an operator-entered
 * carry-over, not an auto-increment).
 */
export function mergeSessionWins(
  participants: readonly Participant[],
  records: readonly DrawRecord[],
): Participant[] {
  const byId = new Map<string, number>();
  const byName = new Map<string, number>();
  for (const r of records) {
    const wins = r.winnerId === undefined ? byName : byId;
    const key = r.winnerId ?? r.winner;
    wins.set(key, (wins.get(key) ?? 0) + 1);
  }
  return participants.map((p) => ({
    ...p,
    cumulativeWins:
      Math.max(0, p.cumulativeWins) + (byId.get(p.id) ?? 0) + (byName.get(p.name) ?? 0),
  }));
}

/** Serialize draw records to CSV with a header row (formula-guarded). */
export function recordsToCSV(records: readonly DrawRecord[]): string {
  const lines = ["prize,winner,at"];
  for (const r of records) {
    lines.push(`${guardField(r.prize)},${guardField(r.winner)},${guardField(r.at)}`);
  }
  return lines.join("\n");
}
