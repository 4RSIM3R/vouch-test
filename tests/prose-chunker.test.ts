import { readFileSync } from "node:fs";

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { chunkProseLog, type ChunkedProseResult } from "~/lib/handover/server/prose-chunker";

const nightLogs = readFileSync(new URL("../data/night-logs.md", import.meta.url), "utf8");

const allChunks = (result: ChunkedProseResult) => [...result.included, ...result.excludedFuture];
const texts = (result: ChunkedProseResult) => result.included.map((chunk) => chunk.text);

describe("chunkProseLog with data/night-logs.md", () => {
  it("excludes the whole log on the morning before it was written", () => {
    const result = chunkProseLog(nightLogs, "2026-05-27");
    expect(result.included).toEqual([]);
    expect(result.excludedFuture).toHaveLength(11);
  });

  it.each([
    ["2026-05-28", "tonight"],
    ["2026-05-29", "prior"],
    ["2026-05-30", "prior"],
  ])("on %s tags every chunk %s", (morning, bucket) => {
    const result = chunkProseLog(nightLogs, morning);
    expect(result.excludedFuture).toEqual([]);
    expect(result.included).toHaveLength(11);
    expect(result.undatedChunkCount).toBe(0);
    for (const chunk of result.included) {
      expect(chunk.bucket).toBe(bucket);
      expect(chunk.parsedMorningDate).toBe("2026-05-28");
      expect(chunk.shiftLabel).toContain("morning Thu 28 May");
    }
  });

  it.each([
    [
      "Room 312 (Chinese)",
      "312 那个 no-show（昨晚的 guaranteed booking）— 我已经按 booking terms 帮他收了一晚的费用了，这件事 settle 了。",
    ],
    [
      "Room 208 (Chinese)",
      "208 房的客人刚才下来说房间的保险箱打不开了，他的护照和一些现金锁在里面，明天一早要退房赶飞机。试过重设密码也不行，要尽快找维修或保险箱公司来开，不然他走不了。",
    ],
    [
      "Room 205 empty-room contradiction",
      "Did my rounds on the 2nd floor and noticed 205 had the door ajar, bed clearly not slept in, no luggage anywhere in the room. The system still shows Mr Chen in 205 as in-house, but it looks like nobody's been in there for a day or two. Flagging in case he checked out early and it never got recorded — someone should reconcile this before we keep billing him for the room.",
    ],
    [
      "Room 210 late check-in",
      "Pretty quiet night overall. One late check-in around 1am, gentleman in 210, all fine, deposit taken.",
    ],
    [
      "coffee machine",
      "That's it from me. Coffee machine in the back is acting up too but that's a daytime problem.",
    ],
  ])("captures the %s entry as its own verbatim chunk", (_name, expected) => {
    expect(texts(chunkProseLog(nightLogs, "2026-05-28"))).toContain(expected);
  });

  it.each(["2026-05-27", "2026-05-28", "2026-05-30"])("cuts only exact substrings on %s", (day) => {
    for (const chunk of allChunks(chunkProseLog(nightLogs, day))) {
      expect(nightLogs.includes(chunk.text)).toBe(true);
    }
  });

  it("gives a chunk the same id whichever morning is selected", () => {
    const key = (day: string) =>
      allChunks(chunkProseLog(nightLogs, day)).map(({ id, text }) => [id, text]);
    expect(key("2026-05-27")).toEqual(key("2026-05-30"));
  });
});

describe("unseen log formats", () => {
  it.each(["## 2026-06-04", "## 2026年6月4日"])("dates the heading %s", (heading) => {
    const log = `${heading}\n\n- Lift stuck on floor 3.\n- Room 101 needs towels.\n`;
    const expected = ["Lift stuck on floor 3.", "Room 101 needs towels."];

    const sameDay = chunkProseLog(log, "2026-06-04");
    expect(texts(sameDay)).toEqual(expected);
    expect(sameDay.included.every((c) => c.bucket === "tonight")).toBe(true);
    expect(sameDay.included.every((c) => c.parsedMorningDate === "2026-06-04")).toBe(true);

    const nextDay = chunkProseLog(log, "2026-06-05");
    expect(nextDay.included.map((c) => c.bucket)).toEqual(["prior", "prior"]);

    const dayBefore = chunkProseLog(log, "2026-06-03");
    expect(dayBefore.included).toEqual([]);
    expect(dayBefore.excludedFuture.map((c) => c.text)).toEqual(expected);
  });

  it("splits several nights in one log", () => {
    const log = "## 2026-06-03\n- first\n\n## 2026-06-04\n- second\n\n## 2026-06-05\n- third\n";
    const result = chunkProseLog(log, "2026-06-04");
    expect(result.included.map((c) => [c.text, c.bucket])).toEqual([
      ["first", "prior"],
      ["second", "tonight"],
    ]);
    expect(result.excludedFuture.map((c) => c.text)).toEqual(["third"]);
    expect(result.sectionCount).toBe(3);
  });

  it("keeps undated free text rather than dropping it", () => {
    const result = chunkProseLog(
      "Guest in 402 wants a wake-up call.\n\nPool pump is noisy.",
      "2026-06-04",
    );
    expect(texts(result)).toEqual(["Guest in 402 wants a wake-up call.", "Pool pump is noisy."]);
    for (const chunk of result.included) {
      expect(chunk.bucket).toBe("undated");
      expect(chunk.parsedMorningDate).toBeNull();
      expect(chunk.shiftLabel).toBeNull();
    }
    expect(result.undatedChunkCount).toBe(2);
  });

  it("preserves HTML verbatim, without escaping or stripping it", () => {
    const note = 'Guest wrote <script>alert(1)</script> & <img src=x onerror="alert(2)">';
    expect(texts(chunkProseLog(`## 2026-06-04\n- ${note}\n`, "2026-06-04"))).toEqual([note]);
  });

  it("reads CRLF logs the same way, keeping the original line breaks inside a chunk", () => {
    const log =
      "## 2026-06-04\r\n\r\n- Lift stuck,\r\n  engineer called.\r\n- Towels for 101.\r\n\r\nAll quiet.\r\n";
    const result = chunkProseLog(log, "2026-06-04");
    expect(texts(result)).toEqual([
      "Lift stuck,\r\n  engineer called.",
      "Towels for 101.",
      "All quiet.",
    ]);
    expect(result.included.every((c) => c.bucket === "tonight")).toBe(true);
    expect(result.included.every((c) => log.includes(c.text))).toBe(true);
  });

  it.each([
    "## Night of 31 Dec → morning 1 Jan",
    "## Night of 31 Dec 2026 → morning 1 Jan",
    "## Night of 31 Dec",
  ])("rolls the year over for %s", (heading) => {
    const log = `${heading}\n- Fireworks complaint.\n`;
    const newYear = chunkProseLog(log, "2027-01-01");
    expect(newYear.included).toMatchObject([{ parsedMorningDate: "2027-01-01", bucket: "tonight" }]);

    const eve = chunkProseLog(log, "2026-12-31");
    expect(eve.included).toEqual([]);
    expect(eve.excludedFuture).toMatchObject([{ parsedMorningDate: "2027-01-01" }]);
  });

  it.each(["", "  \n\t\r\n "])("returns nothing for the blank log %j", (log) => {
    expect(chunkProseLog(log, "2026-06-04")).toEqual({
      included: [],
      excludedFuture: [],
      sectionCount: 0,
      undatedChunkCount: 0,
    });
  });

  it("rejects an impossible morning date", () => {
    expect(() => chunkProseLog("note", "2026-02-30")).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

const isoDate = fc
  .integer({ min: 0, max: 20 })
  .map((day) => new Date(Date.UTC(2026, 11, 22 + day)).toISOString().slice(0, 10));

const freeText = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 40 }),
  fc.string({ unit: "binary", maxLength: 40 }),
  fc.constantFrom(
    "Room 112 aircon still broken",
    "208 房的客人说保险箱打不开了",
    "<script>alert(1)</script>",
    "<b>bold</b> &amp; &lt;i&gt;",
    "🛎️ guest at the desk 👩‍👩‍👧",
    "due 28 May, call 5月28日",
  ),
);

const headingLine = fc
  .tuple(
    fc.constantFrom("# ", "## ", "### ", "", "**"),
    fc.oneof(
      isoDate,
      isoDate.map((d) => `Night of ${d}`),
      isoDate.map((d) => `${Number(d.slice(5, 7))}月${Number(d.slice(8))}日`),
      fc.constantFrom("Night of 31 Dec → morning 1 Jan", "Maintenance", "Night logs"),
    ),
  )
  .map(([prefix, title]) => `${prefix}${title}${prefix === "**" ? "**" : ""}`);

const logLine = fc.oneof(
  { weight: 3, arbitrary: freeText },
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.constantFrom("- ", "* ", "1. ", "• ", "  - ", "\t- ", "> ", "  "), freeText)
      .map(([prefix, text]) => prefix + text),
  },
  { weight: 2, arbitrary: headingLine },
  { weight: 2, arbitrary: fc.constantFrom("", "   ", "---", "***") },
);

const proseLog = fc
  .array(fc.tuple(logLine, fc.constantFrom("\n", "\r\n", "\n\n", "\r")), { maxLength: 30 })
  .map((lines) => lines.map(([line, lineBreak]) => line + lineBreak).join(""));

describe("properties", () => {
  it("cuts every chunk verbatim from the source", async () => {
    await fc.assert(
      fc.property(proseLog, isoDate, (log, morning) => {
        for (const chunk of allChunks(chunkProseLog(log, morning))) {
          expect(chunk.text.trim()).not.toBe("");
          expect(log.includes(chunk.text)).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("never reuses a chunk id", async () => {
    await fc.assert(
      fc.property(proseLog, isoDate, (log, morning) => {
        const ids = allChunks(chunkProseLog(log, morning)).map((chunk) => chunk.id);
        expect(new Set(ids).size).toBe(ids.length);
      }),
      { numRuns: 300 },
    );
  });

  it("never includes prose dated after the selected morning", async () => {
    await fc.assert(
      fc.property(proseLog, isoDate, (log, morning) => {
        const result = chunkProseLog(log, morning);
        for (const { parsedMorningDate: date, bucket } of result.included) {
          expect(date === null || date <= morning).toBe(true);
          expect(bucket).toBe(date === null ? "undated" : date === morning ? "tonight" : "prior");
        }
        for (const { parsedMorningDate: date } of result.excludedFuture) {
          expect(date !== null && date > morning).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });

  // Checks against the dates the log was built from, not the dates the chunker reports.
  it("files each note under the date of the heading it was written beneath", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.record({ date: isoDate, notes: fc.integer({ min: 1, max: 4 }) }), {
          minLength: 1,
          maxLength: 6,
        }),
        isoDate,
        fc.constantFrom("\n", "\r\n"),
        (sections, morning, lineBreak) => {
          const expected = sections.flatMap(({ date, notes }, s) =>
            Array.from({ length: notes }, (_, n) => ({ text: `note s${s}n${n} end`, date })),
          );
          const log = sections
            .flatMap(({ date, notes }, s) => [
              `## ${date}`,
              ...Array.from({ length: notes }, (_, n) => `- note s${s}n${n} end`),
              "",
            ])
            .join(lineBreak);

          const result = chunkProseLog(log, morning);
          const pick = (keep: (date: string) => boolean) =>
            expected.filter((e) => keep(e.date)).map((e) => [e.text, e.date]);
          const actual = (chunks: ChunkedProseResult["included"]) =>
            chunks.map((c) => [c.text, c.parsedMorningDate]);
          expect(actual(result.included)).toEqual(pick((date) => date <= morning));
          expect(actual(result.excludedFuture)).toEqual(pick((date) => date > morning));
        },
      ),
      { numRuns: 200 },
    );
  });
});
