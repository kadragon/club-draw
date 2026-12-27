import { describe, expect, it } from "vitest";
import {
  mergeSessionWins,
  parseRoster,
  participantsToCSV,
  recordsToCSV,
  splitDuplicateRows,
} from "../src/csv.js";
import type { DrawRecord, Participant } from "../src/types.js";

describe("parseRoster", () => {
  it("parses name-only and name,cumulative lines", () => {
    expect(parseRoster("Alice\nBob,2\nCarol, 3")).toEqual([
      { name: "Alice", cumulativeWins: 0 },
      { name: "Bob", cumulativeWins: 2 },
      { name: "Carol", cumulativeWins: 3 },
    ]);
  });

  it("skips blank lines and trims whitespace", () => {
    expect(parseRoster("  Alice  \n\n   \n Bob , 1 ")).toEqual([
      { name: "Alice", cumulativeWins: 0 },
      { name: "Bob", cumulativeWins: 1 },
    ]);
  });

  it("ignores a leading header row", () => {
    expect(parseRoster("name,cumulativeWins\nAlice,1")).toEqual([
      { name: "Alice", cumulativeWins: 1 },
    ]);
  });

  it("ignores a header that follows blank records", () => {
    expect(parseRoster("\n , \nname,cumulativeWins\nKim,1")).toEqual([
      { name: "Kim", cumulativeWins: 1 },
    ]);
  });

  it("imports a person called name on any later record", () => {
    expect(parseRoster("\nname,cumulativeWins\nname,2\nKim\nname")).toEqual([
      { name: "name", cumulativeWins: 2 },
      { name: "Kim", cumulativeWins: 0 },
      { name: "name", cumulativeWins: 0 },
    ]);
  });

  it.each([
    ["Name,3", { name: "Name", cumulativeWins: 3 }],
    ["name, 0 ", { name: "name", cumulativeWins: 0 }],
  ])("imports a first person called name with a count: %s", (row, person) => {
    expect(parseRoster(`${row}\nKim,0`)).toEqual([person, { name: "Kim", cumulativeWins: 0 }]);
  });

  it.each(["name", "Name,", "name,cumulativeWins", "name,cumulativeWins,apostrophes-guarded"])(
    "still reads %s as a header",
    (header) => {
      expect(parseRoster(`${header}\nKim,1`)).toEqual([{ name: "Kim", cumulativeWins: 1 }]);
    },
  );

  it("defaults non-numeric or negative cumulative to 0", () => {
    expect(parseRoster("Alice,foo\nBob,-4")).toEqual([
      { name: "Alice", cumulativeWins: 0 },
      { name: "Bob", cumulativeWins: 0 },
    ]);
  });

  it("keeps a double quote inside a name and does not join the next line", () => {
    expect(parseRoster('Kim "Ace" Lee\nKim 5" Lee\nPark,2')).toEqual([
      { name: 'Kim "Ace" Lee', cumulativeWins: 0 },
      { name: 'Kim 5" Lee', cumulativeWins: 0 },
      { name: "Park", cumulativeWins: 2 },
    ]);
  });

  it("reads a quoted field after leading spaces", () => {
    expect(parseRoster('Bob, "3"\n "Lee, Jr.",1')).toEqual([
      { name: "Bob", cumulativeWins: 3 },
      { name: "Lee, Jr.", cumulativeWins: 1 },
    ]);
  });

  it.each([
    ['"Kim\nPark,2\nLee', ['"Kim', "Park", "Lee"]],
    ['"Kim\r\nPark,2', ['"Kim', "Park"]],
    ['"Kim""\nPark', ['"Kim""', "Park"]],
    // The next quote opens another name; it does not close the first one.
    ['"Kim\n"Lee, Jr.",2\nPark', ['"Kim', "Lee, Jr.", "Park"]],
    ['"Kim\nLee "Ace" Park\nChoi', ['"Kim', 'Lee "Ace" Park', "Choi"]],
  ])("reads a leading quote that is never closed as text: %j", (text, names) => {
    expect(parseRoster(text).map((r) => r.name)).toEqual(names);
  });

  it("ends a quoted field with a line break before any kind of space", () => {
    expect(parseRoster('"Kim\nLee"\u3000,2\n"Park\nChoi"\u00a0 \nJung')).toEqual([
      { name: "Kim\nLee", cumulativeWins: 2 },
      { name: "Park\nChoi", cumulativeWins: 0 },
      { name: "Jung", cumulativeWins: 0 },
    ]);
  });

  it("handles CRLF line endings", () => {
    expect(parseRoster("Alice,1\r\nBob,2")).toEqual([
      { name: "Alice", cumulativeWins: 1 },
      { name: "Bob", cumulativeWins: 2 },
    ]);
  });
});

describe("CSV roundtrip", () => {
  const participants: Participant[] = [
    { id: "1", name: "Alice", cumulativeWins: 0 },
    { id: "2", name: "Bob, Jr.", cumulativeWins: 3 }, // comma forces quoting
    { id: "3", name: 'Eve "the win"', cumulativeWins: 1 }, // quote escaping
    { id: "4", name: '"Ace" Kim 5"', cumulativeWins: 0 }, // quotes at both ends
  ];

  it("participantsToCSV -> parseRoster preserves name and cumulative", () => {
    const csv = participantsToCSV(participants);
    const back = parseRoster(csv);
    expect(back).toEqual(
      participants.map((p) => ({ name: p.name, cumulativeWins: p.cumulativeWins })),
    );
  });

  it("quotes fields containing commas", () => {
    const csv = participantsToCSV(participants);
    expect(csv).toContain('"Bob, Jr.",3');
  });

  it("roundtrips a name containing an embedded newline", () => {
    const ps: Participant[] = [{ id: "1", name: "Alice\nBob", cumulativeWins: 2 }];
    expect(parseRoster(participantsToCSV(ps))).toEqual([{ name: "Alice\nBob", cumulativeWins: 2 }]);
  });

  it("roundtrips names with a leading quote next to names with line breaks", () => {
    const names = ['"Kim', '"Kim\n"Lee, Jr."', 'Park\n"', '"\r\n",', '""'];
    const ps: Participant[] = names.map((name) => ({ id: name, name, cumulativeWins: 1 }));
    expect(parseRoster(participantsToCSV(ps)).map((r) => r.name)).toEqual(names);
  });
});

describe("CSV formula injection (export hardening)", () => {
  it("prefixes a guard apostrophe on export and reverses it on import", () => {
    const ps: Participant[] = [{ id: "1", name: "=SUM(A1)", cumulativeWins: 0 }];
    const csv = participantsToCSV(ps);
    expect(csv).toContain("'=SUM(A1)");
    expect(parseRoster(csv)).toEqual([{ name: "=SUM(A1)", cumulativeWins: 0 }]);
  });

  it("keeps an apostrophe that belongs to the name in front of a formula sign", () => {
    const names = ["+Kim", "'+Kim", "''+Kim"];
    const ps: Participant[] = names.map((name) => ({ id: name, name, cumulativeWins: 0 }));
    const csv = participantsToCSV(ps);
    expect(csv.split("\n").slice(1)).toEqual(["'+Kim,0,", "''+Kim,0,", "'''+Kim,0,"]);
    expect(parseRoster(csv).map((r) => r.name)).toEqual(names);
  });

  it("reads a marked export from before its rows had a third field", () => {
    const csv = "name,cumulativeWins,apostrophes-guarded\n'+Kim,0\n''+Kim,2";
    expect(parseRoster(csv)).toEqual([
      { name: "+Kim", cumulativeWins: 0 },
      { name: "'+Kim", cumulativeWins: 2 },
    ]);
  });

  it("reads a pasted roster or an earlier export without dropping a second apostrophe", () => {
    const rows = "'+Kim,0\n''+Kim,0";
    const expected = ["+Kim", "''+Kim"];
    expect(parseRoster(rows).map((r) => r.name)).toEqual(expected);
    expect(parseRoster(`name,cumulativeWins\n${rows}`).map((r) => r.name)).toEqual(expected);
  });

  it("marks the header only when a name needs the extra guard", () => {
    const header = (name: string) =>
      participantsToCSV([{ id: "1", name, cumulativeWins: 0 }]).split("\n")[0];
    expect(header("+Kim")).toBe("name,cumulativeWins");
    expect(header("'tis Bob")).toBe("name,cumulativeWins");
    expect(header("'+Kim")).toBe("name,cumulativeWins,apostrophes-guarded");
  });

  it("guards record export fields starting with = + - @", () => {
    const csv = recordsToCSV([{ prize: "@cmd", winner: "-2+3", at: "2026-01-01" }]);
    expect(csv.split("\n")[1]).toBe("'@cmd,'-2+3,2026-01-01");
  });

  it("exports record names that differ only by an apostrophe as different values", () => {
    const at = "2026-01-01";
    const csv = recordsToCSV([
      { prize: "+1", winner: "+Kim", at },
      { prize: "'+1", winner: "'+Kim", at },
      { prize: "'90s set", winner: "'tis Bob", at },
    ]);
    expect(csv.split("\n").slice(1)).toEqual([
      "'+1,'+Kim,2026-01-01",
      "''+1,''+Kim,2026-01-01",
      "'90s set,'tis Bob,2026-01-01",
    ]);
  });

  it("leaves a legitimate apostrophe name untouched", () => {
    const ps: Participant[] = [{ id: "1", name: "'tis Bob", cumulativeWins: 0 }];
    expect(parseRoster(participantsToCSV(ps))).toEqual([{ name: "'tis Bob", cumulativeWins: 0 }]);
  });
});

describe("recordsToCSV", () => {
  it("emits a header and one row per record", () => {
    const records: DrawRecord[] = [
      { prize: "1st", winner: "Alice", at: "2026-06-02T00:00:00.000Z" },
      { prize: "2nd, special", winner: "Bob", at: "2026-06-02T00:01:00.000Z" },
    ];
    const csv = recordsToCSV(records);
    const lines = csv.split("\n");
    expect(lines[0]).toBe("prize,winner,at");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('"2nd, special",Bob,2026-06-02T00:01:00.000Z');
  });
});

describe("mergeSessionWins", () => {
  const participants: Participant[] = [
    { id: "1", name: "Alice", cumulativeWins: 2 },
    { id: "2", name: "Bob", cumulativeWins: 0 },
    { id: "3", name: "Carol", cumulativeWins: 1 },
  ];
  const rec = (winner: string): DrawRecord => ({ prize: "p", winner, at: "2026-06-02" });

  it("adds session wins to matching participant by name", () => {
    const merged = mergeSessionWins(participants, [rec("Alice")]);
    expect(merged.find((p) => p.name === "Alice")?.cumulativeWins).toBe(3);
  });

  it("accumulates multiple wins for the same person", () => {
    const merged = mergeSessionWins(participants, [rec("Bob"), rec("Bob"), rec("Bob")]);
    expect(merged.find((p) => p.name === "Bob")?.cumulativeWins).toBe(3);
  });

  it("keeps existing cumulative for participants with no session wins", () => {
    const merged = mergeSessionWins(participants, [rec("Alice")]);
    expect(merged.find((p) => p.name === "Carol")?.cumulativeWins).toBe(1);
  });

  it("does not mutate the input participants", () => {
    mergeSessionWins(participants, [rec("Alice"), rec("Bob")]);
    expect(participants.map((p) => p.cumulativeWins)).toEqual([2, 0, 1]);
  });

  it("ignores records whose winner matches no participant", () => {
    const merged = mergeSessionWins(participants, [rec("Unknown")]);
    expect(merged.map((p) => p.cumulativeWins)).toEqual([2, 0, 1]);
  });

  it("distinguishes a winner id from another participant's name in both record formats", () => {
    const roster = [
      { id: "key", name: "A", cumulativeWins: 0 },
      { id: "other", name: "key", cumulativeWins: 0 },
    ];
    const totals = (record: DrawRecord) =>
      mergeSessionWins(roster, [record]).map((p) => p.cumulativeWins);
    expect(totals({ ...rec("A"), winnerId: "key" })).toEqual([1, 0]);
    expect(totals(rec("key"))).toEqual([0, 1]);
  });

  it("credits only the winning participant when names collide (by winnerId)", () => {
    const dupes: Participant[] = [
      { id: "a", name: "Bob", cumulativeWins: 0 },
      { id: "b", name: "Bob", cumulativeWins: 0 },
    ];
    const recId = (winnerId: string, winner: string): DrawRecord => ({
      prize: "p",
      winner,
      winnerId,
      at: "2026-06-02",
    });
    const merged = mergeSessionWins(dupes, [recId("a", "Bob")]);
    expect(merged.find((p) => p.id === "a")?.cumulativeWins).toBe(1);
    expect(merged.find((p) => p.id === "b")?.cumulativeWins).toBe(0);
  });
});

describe("splitDuplicateRows", () => {
  const roster = (...names: string[]): Participant[] =>
    names.map((name) => ({ id: name, name, cumulativeWins: 0, excluded: false }));

  it("keeps every row when no name collides", () => {
    const rows = [
      { name: "Alice", cumulativeWins: 0 },
      { name: "Bob", cumulativeWins: 1 },
    ];
    expect(splitDuplicateRows(roster("Carol"), rows)).toEqual({ fresh: rows, duplicates: [] });
  });

  it("drops rows whose name is already on the roster", () => {
    const rows = [
      { name: "Alice", cumulativeWins: 0 },
      { name: "Bob", cumulativeWins: 1 },
    ];
    expect(splitDuplicateRows(roster("Alice"), rows)).toEqual({
      fresh: [{ name: "Bob", cumulativeWins: 1 }],
      duplicates: ["Alice"],
    });
  });

  it("drops a name repeated within the same batch", () => {
    const rows = [
      { name: "Alice", cumulativeWins: 0 },
      { name: "Alice", cumulativeWins: 3 },
    ];
    expect(splitDuplicateRows([], rows)).toEqual({
      fresh: [{ name: "Alice", cumulativeWins: 0 }],
      duplicates: ["Alice"],
    });
  });

  it("reports each duplicate name once, in first-seen order", () => {
    const rows = [
      { name: "Bob", cumulativeWins: 0 },
      { name: "Alice", cumulativeWins: 0 },
      { name: "Bob", cumulativeWins: 0 },
    ];
    expect(splitDuplicateRows(roster("Alice", "Bob"), rows).duplicates).toEqual(["Bob", "Alice"]);
  });

  it("treats a re-import of the whole roster as all duplicates", () => {
    const rows = [
      { name: "Alice", cumulativeWins: 2 },
      { name: "Bob", cumulativeWins: 0 },
    ];
    expect(splitDuplicateRows(roster("Alice", "Bob"), rows).fresh).toEqual([]);
  });

  it("does not fold case — a deliberate case variant still imports", () => {
    const rows = [{ name: "alice", cumulativeWins: 0 }];
    expect(splitDuplicateRows(roster("Alice"), rows)).toEqual({ fresh: rows, duplicates: [] });
  });
});
