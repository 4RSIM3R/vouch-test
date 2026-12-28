/**
 * Splits free-text night logs into verbatim excerpts and dates each one from its section
 * heading. Chunks are always cut from the source by offset, never rebuilt, so every
 * `chunk.text` is an exact substring that citations can be checked against.
 */

import { getPreviousCalendarDate } from "./time-window";

export type ProseBucket = "tonight" | "prior" | "undated";

export interface ProseChunk {
  /** Numbered in document order across all chunks, so an id does not depend on `morningDate`. */
  id: string;
  /** Exact substring of the source text. */
  text: string;
  /** Heading text; a sub-heading that inherits its date reads "Dated heading › Sub-heading". */
  shiftLabel: string | null;
  parsedMorningDate: string | null;
  bucket: ProseBucket;
}

export interface ChunkedProseResult {
  included: ProseChunk[];
  /** Chunks from shifts after `morningDate`. Their `bucket` is not meaningful. */
  excludedFuture: ProseChunk[];
  /** Sections that produced at least one chunk. */
  sectionCount: number;
  undatedChunkCount: number;
}

// ---------------------------------------------------------------------------
// Dates in headings
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])";
const WEEKDAY =
  "(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?(?![a-z])|(?:周|週|星期|礼拜|禮拜)[一二三四五六日天])";
const ORDINAL = "(?:st|nd|rd|th)?";

interface DateMatch {
  start: number;
  end: number;
  year: number | null;
  month: number;
  day: number;
}

interface HeadingDate extends DateMatch {
  iso: string;
}

type DateParts = [year: string | undefined, month: string, day: string];

const DATE_PATTERNS: { regex: RegExp; read: (m: RegExpMatchArray) => DateParts }[] = [
  {
    // 2026-05-28, 2026/05/28
    regex: /(?<!\d)(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d)/g,
    read: (m) => [m[1], m[3], m[4]],
  },
  {
    // 28/05/2026 or 05/28/2026; skipped when day and month cannot be told apart.
    regex: /(?<!\d)(\d{1,2})([-/.])(\d{1,2})\2(\d{4})(?!\d)/g,
    read: (m) => {
      if (Number(m[1]) > 12) return [m[4], m[3], m[1]];
      if (Number(m[3]) > 12 || m[1] === m[3]) return [m[4], m[1], m[3]];
      return [m[4], "0", "0"];
    },
  },
  {
    // 2026年5月28日, 5月28日
    regex: /(?<!\d)(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})(?!\d)\s*[日号號]?/g,
    read: (m) => [m[1], m[2], m[3]],
  },
  {
    // 28 May, 28th of May 2026, 28-May-2026; not the verb in "room 12 may need".
    regex: new RegExp(
      `(?<!\\d)(\\d{1,2})${ORDINAL}[\\s-]*(?:of\\s+)?${MONTH}\\.?(?!\\s+(?:be|have|need|not|want|still|also|require|leave|come|go)\\b)(?:[\\s,-]+(\\d{4})(?!\\d))?`,
      "gi",
    ),
    read: (m) => [m[3], m[2], m[1]],
  },
  {
    // May 28, May 28th, 2026
    regex: new RegExp(
      `(?<![a-z])${MONTH}\\.?\\s*(\\d{1,2})(?![\\d:])${ORDINAL}(?:[\\s,]+(\\d{4})(?!\\d))?`,
      "gi",
    ),
    read: (m) => [m[3], m[1], m[2]],
  },
];

function toIso(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  const isReal =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
  return isReal ? date.toISOString().slice(0, 10) : null;
}

function nextDay(iso: string): string {
  return new Date(Date.parse(iso) + DAY_MS).toISOString().slice(0, 10);
}

/** The year that puts a yearless date closest to `reference`, e.g. 31 Dec seen from 1 Jan. */
function inferIso(month: number, day: number, reference: string): string | null {
  const referenceMs = Date.parse(reference);
  const year = Number(reference.slice(0, 4));
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of [year, year - 1, year + 1]) {
    const iso = toIso(candidate, month, day);
    const distance = iso ? Math.abs(Date.parse(iso) - referenceMs) : Infinity;
    if (distance < bestDistance) {
      best = iso;
      bestDistance = distance;
    }
  }
  return best;
}

function findDates(text: string, morningDate: string): HeadingDate[] {
  const matches: DateMatch[] = [];
  for (const { regex, read } of DATE_PATTERNS) {
    for (const match of text.matchAll(regex)) {
      const [year, month, day] = read(match);
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        year: year ? Number(year) : null,
        month: /^\d/.test(month)
          ? Number(month)
          : MONTHS.indexOf(month.slice(0, 3).toLowerCase()) + 1,
        day: Number(day),
      });
    }
  }
  matches.sort((a, b) => a.start - b.start || b.end - a.end);

  // "31 Dec 2025 → 1 Jan": the written year anchors the date without one.
  const dated = matches.find((match) => match.year !== null);
  const anchor = (dated && toIso(dated.year!, dated.month, dated.day)) ?? morningDate;

  const dates: HeadingDate[] = [];
  let lastEnd = 0;
  for (const match of matches) {
    if (match.start < lastEnd) continue;
    const iso =
      match.year === null
        ? inferIso(match.month, match.day, anchor)
        : toIso(match.year, match.month, match.day);
    if (!iso) continue;
    lastEnd = match.end;
    dates.push({ ...match, iso });
  }
  return dates;
}

const LEAD_IN = `(?:\\s|of|the|on|,|${WEEKDAY}|[()（）])*$`;
const MORNING_BEFORE = new RegExp(`(?:\\bmorning|早上|早晨|清晨|上午)${LEAD_IN}`, "i");
const ARROW_BEFORE = new RegExp(`(?:→|⇒|➜|➡|[-–=]>|\\b(?:to|until|till)\\b|至|到)${LEAD_IN}`, "i");
const NIGHT_BEFORE = new RegExp(`\\b(?:night|evening)\\s+of${LEAD_IN}`, "i");
const MORNING_AFTER = /^\s*(?:morning\b|早上|早晨|清晨|上午)/i;
const NIGHT_AFTER = /^\s*(?:晚|夜)/;
/** The bare second day in "May 27-28" or "5月27日至28日". */
const RANGE_AFTER =
  /^\s*(?:[-–—/~～→至到]|->|to\b)\s*(\d{1,2})(?![\d:])(?=\s*(?:$|[,.;:()（）*日号號]|st|nd|rd|th|\d{4}))/i;

/** The date of the morning a shift ended on, or null if the heading names no date. */
function parseHeadingMorningDate(heading: string, morningDate: string): string | null {
  const dates = findDates(heading, morningDate);
  if (dates.length === 0) return null;
  const before = (date: HeadingDate) => heading.slice(0, date.start);
  const after = (date: HeadingDate) => heading.slice(date.end);

  const explicit =
    dates.find((date) => MORNING_BEFORE.test(before(date))) ??
    dates.find((date) => MORNING_AFTER.test(after(date))) ??
    dates.filter((date) => ARROW_BEFORE.test(before(date))).at(-1);
  if (explicit) return explicit.iso;

  // "27 May / 28 May": two consecutive days are the evening and the morning of one shift.
  const [first, second] = dates;
  const following = nextDay(first.iso);
  if (second?.iso === following) return following;
  const range = RANGE_AFTER.exec(after(first));
  if (range && Number(range[1]) === Number(following.slice(8))) return following;

  // "Night of 27 May" names only the evening, so that shift ended the next morning.
  if (NIGHT_BEFORE.test(before(first)) || NIGHT_AFTER.test(after(first))) return following;
  return first.iso;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/** Offsets into the source text, excluding the line break. */
interface Line {
  start: number;
  end: number;
  text: string;
}

interface Section {
  /** 1-6 for markdown headings, 0 for plain date lines (which outrank them), -1 for the preamble. */
  level: number;
  heading: Line | null;
  label: string | null;
  morningDate: string | null;
  lines: Line[];
}

const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^\s*([-*_=])(?:\s*\1){2,}\s*$/;
const BULLET = /^(\s*)(?:(?:[-*+–—]|\d{1,2}[.)])\s+|(?:[•·‣▪◦●]|\d{1,2}、)\s*)/;
const TITLE = /\b(?:logs?|handovers?|notes?|reports?|journal)\b|日志|日誌|记录|記錄|交班|交接/i;
const HEADER_FILLER = new RegExp(
  `${WEEKDAY}|\\d{1,2}:\\d{2}|\\b(?:nights?|shifts?|mornings?|evenings?|of|the|to|and|until|till|dates?|logs?|handovers?|notes?|reports?|am|pm)\\b|夜班|晚班|早上|早晨|清晨|上午|晚上|凌晨|日志|日誌|记录|記錄|交班|交接|[至到晚夜早]|[\\p{P}\\p{S}\\s]`,
  "giu",
);
const HEADER_START = new RegExp(
  `^[\\s*_]*(?:nights?\\b|shifts?\\b|mornings?\\b|evenings?\\b|handovers?\\b|dates?\\b|${WEEKDAY}|夜班|晚班|交班)`,
  "i",
);

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (const match of text.matchAll(/\r\n|\n|\r/g)) {
    lines.push({ start, end: match.index, text: text.slice(start, match.index) });
    start = match.index + match[0].length;
  }
  lines.push({ start, end: text.length, text: text.slice(start) });
  return lines;
}

/** True if a line holds nothing but dates and shift words, e.g. "**Thu 28 May - night shift**". */
function isPureDateLine(text: string, dates: DateMatch[]): boolean {
  let rest = text;
  for (const { start, end } of [...dates].reverse()) {
    rest = `${rest.slice(0, start)} ${rest.slice(end)}`;
  }
  return rest.replace(HEADER_FILLER, "") === "";
}

/**
 * Recognises shift headings written without `#`. `keepLine` is set when the line also says
 * something beyond the date, so that it is kept as a chunk too.
 */
function readPlainHeading(
  line: Line,
  followsRule: boolean,
  morningDate: string,
): { keepLine: boolean } | null {
  if (line.text.length > 160 || BULLET.test(line.text)) return null;
  const dates = findDates(line.text, morningDate);
  if (dates.length === 0) return null;
  if (isPureDateLine(line.text, dates)) return { keepLine: false };

  const bare = line.text.replace(/\s*[(（][^()（）]*[)）][\s*_]*$/, "");
  const isHeading =
    isPureDateLine(bare, findDates(bare, morningDate)) ||
    (followsRule &&
      (HEADER_START.test(line.text) || line.text.slice(0, dates[0].start).trim() === ""));
  return isHeading ? { keepLine: true } : null;
}

function splitSections(lines: Line[], morningDate: string): Section[] {
  const sections: Section[] = [
    { level: -1, heading: null, label: null, morningDate: null, lines: [] },
  ];
  /** Enclosing headings of the current section, outermost first. */
  let ancestors: Section[] = [];

  const open = (level: number, heading: Line, title: string, body: Line[]) => {
    ancestors = ancestors.filter((section) => section.level < level);
    const ownDate = parseHeadingMorningDate(title, morningDate);
    // "### Maintenance" under a dated heading belongs to that shift.
    const parent = ownDate ? undefined : ancestors.filter((section) => section.morningDate).at(-1);
    const section: Section = {
      level,
      heading,
      label: (parent ? `${parent.label} › ${title}` : title) || null,
      morningDate: ownDate ?? parent?.morningDate ?? null,
      lines: body,
    };
    ancestors.push(section);
    sections.push(section);
  };

  let previous: "break" | "rule" | "text" = "break";
  for (const line of lines) {
    const heading = HEADING.exec(line.text);
    if (heading) {
      open(heading[1].length, line, heading[2], []);
      previous = "break";
      continue;
    }
    if (line.text.trim() === "") {
      if (previous === "text") previous = "break";
    } else if (RULE.test(line.text)) {
      previous = "rule";
    } else {
      const plain =
        previous === "text" ? null : readPlainHeading(line, previous === "rule", morningDate);
      previous = "text";
      if (plain) {
        const title = line.text.replace(/^[\s*_]+|[\s*_]+$/g, "");
        open(0, line, title, plain.keepLine ? [line] : []);
        // The body may start on the very next line, but is never a second heading.
        continue;
      }
    }
    sections[sections.length - 1].lines.push(line);
  }
  return sections;
}

// ---------------------------------------------------------------------------
// Chunks
// ---------------------------------------------------------------------------

interface Span {
  start: number;
  end: number;
}

function indentWidth(text: string): number {
  const indent = /^\s*/.exec(text)![0];
  return indent.replaceAll("\t", "    ").length;
}

/** Chat/WhatsApp timestamped lines start their own chunk even without a blank line between them. */
const TIMESTAMP_ENTRY =
  /^\s*(?:\[\s*\d{1,4}[-/.]\d{1,2}(?:[-/.]\d{2,4})?(?:[,\sT]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?)?\s*\]|\d{1,4}[-/.]\d{1,2}[-/.]\d{2,4}[,\sT]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?\s*[-–—:]|\[\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?\s*\])/i;

/** One span per top-level bullet, timestamped chat line, or blank-line-separated paragraph. */
function splitBody(lines: Line[]): Span[] {
  const spans: Span[] = [];
  let current: (Span & { bulletIndent: number | null }) | null = null;
  let afterBlank = false;

  for (const line of lines) {
    if (line.text.trim() === "") {
      afterBlank = true;
      continue;
    }
    if (RULE.test(line.text)) {
      current = null;
      continue;
    }

    const bullet = BULLET.exec(line.text);
    const isTimestampEntry = !bullet && TIMESTAMP_ENTRY.test(line.text);
    const indent = indentWidth(line.text);
    const bulletIndent: number | null = current?.bulletIndent ?? null;
    // Nested bullets and indented paragraphs stay with their parent, which gives them context.
    const isNested = !isTimestampEntry && bulletIndent !== null && indent >= bulletIndent + 2;
    const isWrapped = !bullet && !isTimestampEntry && !afterBlank;

    if (current && (isNested || isWrapped)) {
      current.end = line.end;
    } else {
      current = {
        start: line.start + (bullet ? bullet[0].length : 0),
        end: line.end,
        bulletIndent: bullet ? indent : null,
      };
      spans.push(current);
    }
    afterBlank = false;
  }
  return spans;
}

/** An explanatory "> ..." note above the first shift. Anything with a number may be operational. */
function isPreambleQuote(text: string): boolean {
  return /^>/.test(text) && !/\d/.test(text);
}

/**
 * Splits `proseText` into chunks and buckets them relative to `morningDate`.
 * Undated text is always included. Throws RangeError if `morningDate` is invalid.
 */
export function chunkProseLog(proseText: string, morningDate: string): ChunkedProseResult {
  getPreviousCalendarDate(morningDate); // Validates the date.

  const result: ChunkedProseResult = {
    included: [],
    excludedFuture: [],
    sectionCount: 0,
    undatedChunkCount: 0,
  };
  if (proseText.trim() === "") return result;

  const sections = splitSections(splitLines(proseText), morningDate);
  const firstDated = sections.findIndex((section) => section.morningDate !== null);
  let count = 0;

  sections.forEach((section, index) => {
    let texts = splitBody(section.lines)
      .map(({ start, end }) => proseText.slice(start, end).trim())
      .filter((text) => /[\p{L}\p{N}\p{S}]/u.test(text));
    if (index < firstDated) texts = texts.filter((text) => !isPreambleQuote(text));

    // A heading with nothing beneath it ("## Room 112 flooded") is itself the note.
    const hasChildren = (sections[index + 1]?.level ?? -1) > section.level;
    const isTitle = section.level === 1 && !section.morningDate && TITLE.test(section.label ?? "");
    if (section.heading && section.lines.every((line) => !line.text.trim())) {
      const title = HEADING.exec(section.heading.text)?.[2];
      if (title && !hasChildren && !isTitle) texts.push(title);
    }
    if (texts.length === 0) return;
    result.sectionCount += 1;

    const date = section.morningDate;
    const bucket: ProseBucket =
      date === null ? "undated" : date === morningDate ? "tonight" : "prior";
    const target = date !== null && date > morningDate ? result.excludedFuture : result.included;
    for (const text of texts) {
      count += 1;
      target.push({
        id: `prose_${count}`,
        text,
        shiftLabel: section.label,
        parsedMorningDate: date,
        bucket,
      });
    }
    if (date === null) result.undatedChunkCount += texts.length;
  });

  return result;
}
