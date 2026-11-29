/**
 * Compiles a parsed query into a parameterised SQL fragment over `cards`.
 *
 * Every value is a bound parameter; nothing user-supplied is ever interpolated.
 * Field names come from a fixed map, so those are not user-supplied either.
 *
 * The fragment is a boolean expression suitable for a WHERE clause, with
 * placeholders numbered from `paramOffset + 1` so it can be embedded in a larger
 * query that already has parameters of its own.
 */

import { eachTerm, type Node } from "./parse";
import type { Op } from "./lex";

export class CompileError extends Error {
  constructor(
    message: string,
    readonly at: number,
    /** What the user typed, so callers can name it without re-deriving. */
    readonly term?: string,
  ) {
    super(message);
    this.name = "CompileError";
  }
}

export interface CompiledQuery {
  sql: string;
  params: unknown[];
}

export interface CompileOptions {
  /** Table alias the fragment is written against. */
  alias?: string;
  /** Placeholders start at this number plus one. */
  paramOffset?: number;
  /**
   * SQL true when the row's printing is not known — a bucket with no
   * printing, drawn with some printing's card-level fields. A printing-level
   * term is then unknown (`NULL`), and matches neither way: SQL's three-valued
   * logic carries it through `and`, `or` and `not` (docs/inventory/buckets.md →
   * *Querying a bucket that leaves a key out*). Absent, every printing is known.
   */
  unknownPrinting?: string;
}

const COLOUR_LETTERS = ["W", "U", "B", "R", "G"] as const;

const COLOUR_NAMES: Record<string, string> = {
  white: "W",
  blue: "U",
  black: "B",
  red: "R",
  green: "G",
};

const RARITY_RANK = ["common", "uncommon", "rare", "mythic"];

/**
 * Fields whose value can differ between printings of a card: unknown for a
 * bucket with no printing. The rest are the card's, the same on every
 * printing. Listed in docs/query-language.md → *Field mapping*.
 */
export const PRINTING_LEVEL: ReadonlySet<string> = new Set(["r", "rarity", "s", "set", "e", "edition", "a", "ft", "game"]);

/** Fields that are matched as substrings of a text column. */
const TEXT_FIELDS: Record<string, string> = {
  name: "name",
  n: "name",
  t: "type_line",
  type: "type_line",
  o: "oracle_text",
  oracle: "oracle_text",
  a: "artist",
  ft: "flavor_text",
};

/** Fields compared as numbers against a REAL column. */
const NUMERIC_FIELDS: Record<string, string> = {
  mv: "cmc",
  cmc: "cmc",
};

/** Numeric fields stored as TEXT, which need the `*` guard. */
const NUMERIC_TEXT_FIELDS: Record<string, string> = {
  pow: "power",
  power: "power",
  tou: "toughness",
  toughness: "toughness",
  loy: "loyalty",
  loyalty: "loyalty",
};

const COLOUR_FIELDS: Record<string, string> = {
  c: "colors",
  color: "colors",
  colour: "colors",
  id: "color_identity",
  identity: "color_identity",
};

const SET_FIELDS = new Set(["s", "set", "e", "edition"]);

/** Recognised but not implementable locally — reported, never silently ignored. */
const UNSUPPORTED: Record<string, string> = {
  is: "`is:` is not supported in local collections yet",
  has: "`has:` is not supported in local collections yet",
  new: "`new:` is not supported in local collections yet",
};

/**
 * `in:` values that are not set codes. Finite lists, matched by name and
 * refused locally for now; anything else is a set code
 * (docs/query-language.md → *Considering: `in:` locally*).
 */
const IN_RARITIES = new Set(["common", "uncommon", "rare", "mythic", "special", "bonus"]);
const IN_GAMES = new Set(["paper", "arena", "mtgo", "astral", "sega"]);
const IN_LANGUAGES = new Set([
  "en", "es", "fr", "de", "it", "pt", "ja", "ko", "ru", "zhs", "zht",
  "he", "la", "grc", "ar", "sa", "ph", "qya",
]);

/** Why an `in:` value is refused locally, or null when it names a set. */
export function inRefusal(value: string): string | null {
  const v = value.trim().toLowerCase();
  const what = IN_RARITIES.has(v) ? "rarity" : IN_GAMES.has(v) ? "game" : IN_LANGUAGES.has(v) ? "language" : null;
  return what && `\`in:\` by ${what} is not supported in local collections yet — only \`in:<set>\``;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/**
 * Parse a colour value into distinct letters.
 * Accepts letters (`rw`), names (`red`), `c` for colourless, `m` for multicolour,
 * and a bare number, which counts colours rather than naming them.
 */
function parseColours(
  raw: string,
  at: number,
): {
  letters: string[];
  colourless: boolean;
  multicolour: boolean;
  count?: number;
} {
  const value = raw.trim().toLowerCase();
  if (!value) throw new CompileError("colour value is empty", at);

  // `c>=2` is "two or more colours", which is how Scryfall reads it. Checked
  // before the letter loop, which would otherwise reject the digit.
  if (/^\d+$/.test(value)) {
    return {
      letters: [],
      colourless: false,
      multicolour: false,
      count: Number(value),
    };
  }

  if (value === "c" || value === "colorless" || value === "colourless") {
    return { letters: [], colourless: true, multicolour: false };
  }
  if (value === "m" || value === "multicolor" || value === "multicolour") {
    return { letters: [], colourless: false, multicolour: true };
  }

  const named = COLOUR_NAMES[value];
  if (named) return { letters: [named], colourless: false, multicolour: false };

  const letters: string[] = [];
  for (const ch of value) {
    const upper = ch.toUpperCase();
    if (!(COLOUR_LETTERS as readonly string[]).includes(upper)) {
      throw new CompileError(`'${ch}' is not a colour`, at, raw);
    }
    if (!letters.includes(upper)) letters.push(upper);
  }
  return { letters, colourless: false, multicolour: false };
}

export function compile(
  node: Node,
  options: CompileOptions = {},
): CompiledQuery {
  const { alias = "c", paramOffset = 0, unknownPrinting } = options;
  const params: unknown[] = [];

  /** Bind a value and return its placeholder. */
  const p = (value: unknown): string => {
    params.push(value);
    return `$${paramOffset + params.length}`;
  };

  const col = (name: string) => `${alias}.${name}`;

  function contains(column: string, value: string): string {
    return `${col(column)} LIKE ${p(`%${escapeLike(value)}%`)} ESCAPE '\\'`;
  }

  function textTerm(column: string, op: Op, value: string): string {
    switch (op) {
      case ":":
        return contains(column, value);
      case "=":
        return `${col(column)} = ${p(value)}`;
      case "!=":
        return `NOT (${contains(column, value)})`;
      default:
        throw new CompileError(`'${op}' cannot be used on text`, 0, value);
    }
  }

  function numericTerm(column: string, op: Op, value: string, at: number): string {
    const n = Number(value);
    if (!Number.isFinite(n)) {
      throw new CompileError(`'${value}' is not a number`, at, value);
    }
    // `:` means equality for numbers, matching Scryfall.
    const sqlOp = op === ":" ? "=" : op;
    return `${col(column)} ${sqlOp} ${p(n)}`;
  }

  /**
   * Power, toughness and loyalty are TEXT and hold `*`, `1+*`, `∞`.
   * SQLite's CAST('*' AS INTEGER) is 0, so an unguarded `pow<=1` matches every
   * `*` creature. Restrict to all-digit values before comparing.
   */
  function numericTextTerm(
    column: string,
    op: Op,
    value: string,
    at: number,
  ): string {
    const n = Number(value);
    if (!Number.isFinite(n)) {
      throw new CompileError(
        `'${value}' is not a number (variable power like * is not supported yet)`,
        at,
        value,
      );
    }
    const sqlOp = op === ":" ? "=" : op;
    const c = col(column);
    return (
      `(${c} GLOB '[0-9]*' AND ${c} NOT GLOB '*[^0-9]*' ` +
      `AND CAST(${c} AS INTEGER) ${sqlOp} ${p(n)})`
    );
  }

  /**
   * Colour comparisons are written to be independent of the order colours are
   * stored in, so nothing here relies on the WUBRG canonicalisation holding.
   * "Exactly RW" is *contains R, contains W, and has two colours* rather than a
   * string equality against `'WR'`.
   */
  function colourTerm(column: string, op: Op, value: string, at: number): string {
    const { letters, colourless, multicolour, count } = parseColours(value, at);
    const c = col(column);

    // The stored string is one letter per colour, so its length is the count.
    if (count !== undefined) {
      // `:` means equality for numbers, matching the other numeric fields.
      return `(LENGTH(${c}) ${op === ":" ? "=" : op} ${p(count)})`;
    }

    if (colourless) {
      return op === "!=" ? `LENGTH(${c}) > 0` : `LENGTH(${c}) = 0`;
    }
    if (multicolour) {
      return op === "!=" ? `LENGTH(${c}) <= 1` : `LENGTH(${c}) > 1`;
    }

    // These are built lazily and only for the branch that uses them: calling
    // `p()` binds a parameter, so constructing all three up front would bind
    // parameters no branch references and corrupt the numbering.
    const containsAll = () =>
      letters.map((l) => `${c} LIKE ${p(`%${l}%`)}`).join(" AND ");
    const withinSet = () => {
      const outside = COLOUR_LETTERS.filter((l) => !letters.includes(l));
      if (!outside.length) return "1=1";
      return outside.map((l) => `${c} NOT LIKE ${p(`%${l}%`)}`).join(" AND ");
    };
    const exactCount = () => `LENGTH(${c}) = ${p(letters.length)}`;

    // Every branch returns a self-contained expression. Returning a bare
    // `a AND b` would mis-associate once embedded in an OR.
    switch (op) {
      // `c:rw` and `c>=rw` both mean "at least these colours".
      case ":":
      case ">=":
        return `(${containsAll()})`;
      case "=":
        return `(${containsAll()} AND ${exactCount()})`;
      case "!=":
        return `NOT (${containsAll()} AND ${exactCount()})`;
      // The Commander identity rule: no colour outside the given set.
      case "<=":
        return `(${withinSet()})`;
      case ">":
        return `(${containsAll()} AND NOT (${exactCount()}))`;
      case "<":
        return `(${withinSet()} AND NOT (${exactCount()}))`;
    }
  }

  function rarityTerm(op: Op, value: string, at: number): string {
    const wanted = value.trim().toLowerCase();
    const full = RARITY_RANK.find((r) => r.startsWith(wanted));
    if (!full) throw new CompileError(`'${value}' is not a rarity`, at, value);

    if (op === ":" || op === "=") return `${col("rarity")} = ${p(full)}`;
    if (op === "!=") return `${col("rarity")} <> ${p(full)}`;

    // Rarity is ordered, so comparisons rank it rather than comparing strings.
    const cases = RARITY_RANK.map((r, i) => `WHEN ${p(r)} THEN ${i}`).join(" ");
    return `(CASE ${col("rarity")} ${cases} ELSE -1 END) ${op} ${p(
      RARITY_RANK.indexOf(full),
    )}`;
  }

  function term(node: Extract<Node, { kind: "term" }>): string {
    const { field, op, value, at } = node;

    // A bare word matches the card name.
    if (field === null) return contains("name", value);

    const key = field.toLowerCase();

    if (UNSUPPORTED[key]) {
      throw new CompileError(UNSUPPORTED[key], at, `${field}${op}${value}`);
    }

    if (TEXT_FIELDS[key]) {
      const column = TEXT_FIELDS[key];
      // artist and flavor_text are not columns; they live in the raw payload.
      if (column === "artist" || column === "flavor_text") {
        const path = column === "artist" ? "$.artist" : "$.flavor_text";
        const expr = `COALESCE(json_extract(${col("data")}, '${path}'), '')`;
        if (op === ":") {
          return `${expr} LIKE ${p(`%${escapeLike(value)}%`)} ESCAPE '\\'`;
        }
        if (op === "=") return `${expr} = ${p(value)}`;
        throw new CompileError(`'${op}' cannot be used on ${field}`, at, value);
      }
      return textTerm(column, op, value);
    }

    if (NUMERIC_FIELDS[key]) {
      return numericTerm(NUMERIC_FIELDS[key], op, value, at);
    }

    if (NUMERIC_TEXT_FIELDS[key]) {
      return numericTextTerm(NUMERIC_TEXT_FIELDS[key], op, value, at);
    }

    if (COLOUR_FIELDS[key]) {
      return colourTerm(COLOUR_FIELDS[key], op, value, at);
    }

    if (key === "r" || key === "rarity") {
      return rarityTerm(op, value, at);
    }

    if (SET_FIELDS.has(key)) {
      const v = value.trim().toLowerCase();
      return op === "!="
        ? `${col("set_code")} <> ${p(v)}`
        : `${col("set_code")} = ${p(v)}`;
    }

    if (key === "in") {
      // Ever printed in the set, whatever printing the row holds: a card-level
      // term, so not in PRINTING_LEVEL. Answered from the set's stored
      // printings; complete once `printingsInSet` has stamped the set, and from
      // what is known until then (docs/query-language.md → *`in:` locally*).
      const refusal = inRefusal(value);
      if (refusal) throw new CompileError(refusal, at, `${field}${op}${value}`);
      if (op !== ":" && op !== "=" && op !== "!=") {
        throw new CompileError(`'${op}' cannot be used on in`, at, value);
      }
      const members = `SELECT s.oracle_id FROM cards s WHERE s.set_code = ${p(value.trim().toLowerCase())}`;
      return `${col("oracle_id")} ${op === "!=" ? "NOT IN" : "IN"} (${members})`;
    }

    if (key === "game") {
      const wanted = value.trim().toLowerCase();
      // `digital` answers paper exactly — it means "not available in paper",
      // so a printing on MTGO and paper is 0 — but it cannot tell Arena from
      // MTGO. Reported rather than answered wrongly, like the `is:` family.
      if (wanted !== "paper") {
        throw new CompileError(
          "only `game:paper` is supported in local collections",
          at,
          value,
        );
      }
      return op === "!=" ? `${col("digital")} = 1` : `${col("digital")} = 0`;
    }

    if (key === "f" || key === "format" || key === "legal") {
      // Parameterised rather than concatenated into the JSON path, so a format
      // name can never alter the expression.
      return `json_extract(${col("legalities")}, '$.' || ${p(
        value.trim().toLowerCase(),
      )}) IN ('legal', 'restricted')`;
    }

    if (key === "kw" || key === "keyword") {
      return (
        `EXISTS (SELECT 1 FROM json_each(${col("keywords")}) ` +
        `WHERE lower(json_each.value) = ${p(value.trim().toLowerCase())})`
      );
    }

    if (key === "layout") {
      return `${col("layout")} = ${p(value.trim().toLowerCase())}`;
    }

    throw new CompileError(
      `unknown field '${field}'`,
      at,
      `${field}${op}${value}`,
    );
  }

  function walk(node: Node): string {
    switch (node.kind) {
      case "term":
        return unknownPrinting && node.field !== null && PRINTING_LEVEL.has(node.field.toLowerCase())
          ? `(CASE WHEN ${unknownPrinting} THEN NULL ELSE (${term(node)}) END)`
          : term(node);
      case "not":
        return `NOT (${walk(node.node)})`;
      case "and":
        return `(${node.nodes.map(walk).join(" AND ")})`;
      case "or":
        return `(${node.nodes.map(walk).join(" OR ")})`;
    }
  }

  return { sql: walk(node), params };
}

/**
 * Every term a local compile would reject, without throwing.
 *
 * Lets the UI say "`is:` is not supported here" up front rather than failing on
 * submit, and lets a caller decide to send the query to Scryfall instead.
 */
export function unsupportedTerms(node: Node): string[] {
  const problems: string[] = [];
  eachTerm(node, (t) => {
    try {
      compile(t);
    } catch (err) {
      if (err instanceof CompileError) {
        problems.push(err.message);
      }
    }
  });
  return problems;
}
