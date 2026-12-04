// Log beautifier: the log viewer's line-rewrite stage. Where Highlighter
// colorizes by user rules, this pass understands log SHAPE — it recognizes
// the `timestamp LEVEL [thread] -class:` prefix, dims the metadata so the
// message pops, folds over-wide lines (single-line JSON dumps) to one row,
// pretty-prints trailing JSON payloads and dims exception stack frames.
//
// Pipeline position: raw tail bytes → LogBeautifier → LogLineFilter → xterm.
// Like the Highlighter it only ever transforms COMPLETE lines; a trailing
// partial line passes through verbatim so follow output never lags. All
// transforms are display-only rewrites of the stream (already-written
// scrollback is not revisited — same contract as the live filter).
import { Highlighter, stripAnsi, styleFor } from "./highlight";
import { t } from "./i18n";

export interface LogBeautifyState {
  /** 结构着色: dim timestamp/thread/class, fixed-width colored level token */
  structure: boolean;
  /** 自动换行: true = over-wide lines wrap naturally across rows; false =
   *  they fold to one row (head + ellipsis + tail + folded badge) */
  wrap: boolean;
  /** JSON 美化: pretty-print a trailing JSON payload (size/row capped) */
  json: boolean;
  /** 栈帧置暗: `at com.foo…` exception frames render dim */
  stack: boolean;
}

const DIM = "\x1b[90m";
// bright cyan: the palettes' brightCyan (One Dark #56b6c2 etc.) stays clearly
// distinct from values on both dark and light backgrounds
const CYAN = "\x1b[96m";
const RESET = "\x1b[39m";
const dim = (text: string): string => `${DIM}${text}${RESET}`;

// leading timestamp shapes seen in the wild: ISO dates, time-only prefixes,
// optional ms and timezone — mirrors the copy-shaping TIMESTAMP_PREFIX
const TS = String.raw`(?:\d{4}-\d{2}-\d{2}[T ])?\d{1,2}:\d{2}:\d{2}(?:[.,]\d{1,6})?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?`;
const LEVELS = "TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|FATAL|CRITICAL|SEVERE";
// structured prefix: ts, level, then the metadata soup that may follow it —
// [thread], a pid and Spring Boot's `---` separator (either side of the
// thread), and a trailing `-logger.class:` column (colon required so plain
// message words are never claimed as metadata)
const STRUCTURED = new RegExp(
  `^(${TS})\\s+(${LEVELS})\\b` +
    String.raw`([ \t:|-]*(?:\[[^\]]*\][ \t]*)?(?:\d+[ \t]+)?(?:-{2,}[ \t]+)?(?:\[[^\]]*\][ \t]*)?(?:-?[A-Za-z_$][\w$.]*[ \t]*:[ \t]*)?)`,
);

const LEVEL_COLOR: Record<string, string> = {
  TRACE: "dim", DEBUG: "dim",
  INFO: "blue", NOTICE: "blue",
  WARN: "yellow", WARNING: "yellow",
  ERROR: "red", FATAL: "red", CRITICAL: "red", SEVERE: "red",
};

// java/js stack frames: `    at com.foo.Bar.method(Bar.java:92)`
const STACK_FRAME = /^\s*at\s+[\w$.]/;

// JSON pretty guards: parse payloads up to 8 KB (bigger ones stay folded or
// plain — a 1 MB single-line JSON must never block the stream on parse +
// stringify), and cap the rendered block so one huge array cannot flush the
// scrollback single-handedly
const JSON_PARSE_MAX = 8192;
const JSON_ROWS_MAX = 40;

function levelSpan(level: string): string {
  const preset = LEVEL_COLOR[level] ?? "cyan";
  const style = styleFor(preset);
  // fixed-width token keeps the message column aligned across levels; the
  // pad spaces live inside the color span (harmless, resets right after)
  return `${style.start}${level.padEnd(5)}${style.end}`;
}

function prettyJsonRows(value: unknown): string[] {
  const rows = JSON.stringify(value, null, 2).split("\n");
  if (rows.length > JSON_ROWS_MAX) {
    const kept = rows.slice(0, JSON_ROWS_MAX);
    kept.push(`${DIM}⋯ ${t("logJsonOmitted")}${RESET}`);
    return kept;
  }
  return rows.map((row) =>
    // one key per row in JSON.stringify output — color just that key
    row.replace(/^(\s*)("[^"]+")(:)/, `$1${CYAN}$2${RESET}$3`),
  );
}

export class LogBeautifier {
  readonly state: LogBeautifyState;
  /** terminal column count — fold width; refreshed by the viewer on fit */
  width = 200;
  private readonly highlighter: Highlighter;
  private decoder = new TextDecoder();
  private encoder = new TextEncoder();
  private pending = "";

  constructor(highlighter: Highlighter, state: LogBeautifyState) {
    this.highlighter = highlighter;
    this.state = state;
  }

  process(chunk: Uint8Array): Uint8Array {
    this.pending += this.decoder.decode(chunk, { stream: true });
    // no complete line yet: hold everything — a partial must never be
    // transformed (its continuation would arrive as a phantom new line)
    if (!this.pending.includes("\n")) return this.encoder.encode("");
    const lines = this.pending.split("\n");
    this.pending = lines.pop() ?? "";
    const out: string[] = [];
    for (const line of lines) out.push(this.transform(line) + "\n");
    return this.encoder.encode(out.join(""));
  }

  private transform(line: string): string {
    // tolerate CRLF log files: decide on the \r-stripped body, re-append after
    const body = line.endsWith("\r") ? line.slice(0, -1) : line;
    const cr = line.endsWith("\r") ? "\r" : "";
    const plain = stripAnsi(body);

    if (this.state.stack && STACK_FRAME.test(plain)) {
      return dim(plain) + cr;
    }

    if (this.state.structure) {
      const match = STRUCTURED.exec(plain);
      if (match) return this.structured(match, plain) + cr;
    }

    // fold check on the plain text; folding an ANSI-styled line would cut
    // spans mid-sequence, so folded rows are rebuilt from plain segments
    if (!this.state.wrap && plain.length > this.width) {
      return this.folded(plain) + cr;
    }
    return this.highlighter.styleCompleteLine(body) + cr;
  }

  /** structured line: m[1]=ts m[2]=level m[3]=consumed metadata, rest=message */
  private structured(match: RegExpExecArray, plain: string): string {
    const [, ts, level, meta] = match;
    const message = plain.slice(match[0].length);
    // a whitespace-only meta (the separator before a bare message) stays
    // unwrapped — no point dimming a space
    const metaOut = meta ? (meta.trim() ? dim(meta) : meta) : "";
    const head = `${dim(ts)} ${levelSpan(level)}${metaOut}`;

    // trailing JSON payload: pretty-print under the entry's prefix row
    if (
      this.state.json &&
      message.length >= 60 &&
      message.length <= JSON_PARSE_MAX &&
      (message.startsWith("{") || message.startsWith("["))
    ) {
      try {
        const rows = prettyJsonRows(JSON.parse(message));
        return [head, ...rows].join("\n");
      } catch {
        /* not valid JSON (truncated by the app, log noise) — fall through */
      }
    }

    if (!this.state.wrap && plain.length > this.width) {
      // fold the message column only; keep the colored prefix as-is. The
      // fold budget must subtract the prefix (timestamp + level + thread +
      // class ≈ 80+ columns on ccs-style logs) or the rebuilt row still
      // overflows the terminal and wraps anyway
      const prefix = ts.length + 1 + Math.max(5, level.length) + meta.length;
      return head + this.foldText(message, this.width - prefix);
    }

    let styled = this.highlighter.styleText(message);
    if (styled === message && (level === "ERROR" || level === "FATAL")) {
      // rules had nothing to say: the level alone still tints the message
      styled = styleFor("red").start + styled + styleFor("red").end;
    }
    return head + styled;
  }

  /** fold an over-wide plain line: head + dim ellipsis + tail + size badge */
  private folded(plain: string): string {
    return this.foldText(plain, this.width);
  }

  /** avail = columns the text itself may occupy (whole row, or the message
   *  column after a structured prefix has taken its share). Head, tail and
   *  badge all shrink to fit so the rebuilt row lands on ONE terminal line. */
  private foldText(text: string, avail: number): string {
    const budget = Math.max(40, avail);
    const badgeFor = (omitted: number): string =>
      omitted >= 1024 ? ` ${t("logFoldPrefix")}+${(omitted / 1024).toFixed(1)}KB` : ` ${t("logFoldPrefix")}+${omitted}`;
    let tailLen = Math.min(42, Math.max(12, budget - 40));
    let badge = badgeFor(text.length - tailLen);
    // 3 cols for " ⋯ " + ~10 cols of CJK/safety margin
    let headLen = budget - tailLen - badge.length - 13;
    if (headLen < 16) {
      // narrow remainder (a long structured prefix ate most of the row):
      // trade tail length down before giving up single-row-ness
      tailLen = Math.max(12, budget - 16 - badge.length - 13);
      badge = badgeFor(text.length - tailLen);
      headLen = Math.max(8, budget - tailLen - badge.length - 13);
    }
    const tail = text.slice(-tailLen);
    const head = text.slice(0, headLen);
    return `${head}${DIM} ⋯ ${RESET}${tail}${dim(badge)}`;
  }
}
