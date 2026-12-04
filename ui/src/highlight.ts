// Log highlighter: colorizes completed output lines by injecting ANSI color
// codes before they reach xterm — a rendering concern, so replays and
// copy-paste behave like normal terminal output.
//
// Safety model: only lines that END within the current chunk are styled; an
// unfinished trailing line passes through immediately so interactive echo and
// prompts never lag. Any chunk that looks like a full-screen application
// (cursor addressing, alternate screen, erase-display) passes through
// untouched, so vim/htop and progress redraws are never disturbed.

export interface HighlightRule {
  id: string;
  name: string;
  // JavaScript regex source, matched case-insensitively
  pattern: string;
  // an ANSI preset name (RULE_PRESETS) or a custom #rrggbb picked on the
  // color wheel — custom colors render as 24-bit truecolor escapes
  color: string;
  // line = tint the whole line, segment = color the matched span only
  mode: "line" | "segment";
  enabled: boolean;
}

export interface HighlightSettings {
  enabled: boolean;
  rules: HighlightRule[];
}

export const DEFAULT_RULES: HighlightRule[] = [
  { id: "error", name: "ERROR", pattern: "\\b(ERROR|FATAL|PANIC|CRITICAL|SEVERE)\\b|严重错误", color: "red", mode: "line", enabled: true },
  { id: "exception", name: "异常/失败", pattern: "Exception|Traceback|\\bFAILED\\b|致命|失败", color: "red", mode: "line", enabled: true },
  { id: "warn", name: "WARN", pattern: "\\b(WARN|WARNING)\\b|警告", color: "yellow", mode: "line", enabled: true },
  { id: "info", name: "INFO", pattern: "\\bINFO\\b|信息", color: "blue", mode: "segment", enabled: true },
  { id: "debug", name: "DEBUG", pattern: "\\b(DEBUG|TRACE|VERBOSE)\\b|调试", color: "dim", mode: "segment", enabled: true },
  { id: "ok", name: "SUCCESS", pattern: "\\b(SUCCESS|DONE|OK)\\b|成功", color: "green", mode: "segment", enabled: true },
];

export const RULE_PRESETS = ["red", "yellow", "blue", "green", "cyan", "magenta", "dim"] as const;

// legacy alias: the preset list (rule colors may now also be custom hex)
export const RULE_COLORS: string[] = [...RULE_PRESETS];

// display hex per preset color (mirrors the bright ANSI variants the presets
// emit) so the settings page can render each rule as a color swatch
export const RULE_COLOR_HEX: Record<string, string> = {
  red: "#f14c4c",
  yellow: "#f5f543",
  blue: "#3b8eea",
  green: "#23d18b",
  cyan: "#29b8db",
  magenta: "#d670d6",
  dim: "#767676",
};

// style presets: bold + bright foreground stay readable on dark and light
// backgrounds; dim only lowers intensity
const STYLES: Record<string, { start: string; end: string }> = {
  red: { start: "\x1b[1;91m", end: "\x1b[22;39m" },
  yellow: { start: "\x1b[1;93m", end: "\x1b[22;39m" },
  blue: { start: "\x1b[1;94m", end: "\x1b[22;39m" },
  green: { start: "\x1b[1;92m", end: "\x1b[22;39m" },
  cyan: { start: "\x1b[1;96m", end: "\x1b[22;39m" },
  magenta: { start: "\x1b[1;95m", end: "\x1b[22;39m" },
  dim: { start: "\x1b[2;90m", end: "\x1b[22;39m" },
};

// hexToRgb parses #rgb / #rrggbb; null when not a hex color
function hexToRgb(color: string): [number, number, number] | null {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!hex) return null;
  let digits = hex[1];
  if (digits.length === 3) {
    digits = digits[0] + digits[0] + digits[1] + digits[1] + digits[2] + digits[2];
  }
  const value = parseInt(digits, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

// isRuleColor: valid stored value — a known preset or a #rrggbb custom pick
export function isRuleColor(color: unknown): color is string {
  return typeof color === "string" && (color in STYLES || hexToRgb(color) !== null);
}

// styleFor maps a rule color to the SGR pair the highlighter injects.
// Presets keep their tuned bright-ANSI codes; custom wheel picks become
// 24-bit truecolor (bold + 38;2;r;g;b), which xterm renders exactly.
export function styleFor(color: string): { start: string; end: string } {
  if (STYLES[color]) return STYLES[color];
  const rgb = hexToRgb(color);
  if (rgb) return { start: `\x1b[1;38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`, end: "\x1b[22;39m" };
  return STYLES.cyan;
}

// ANSI CSI/OSC sequence matcher — styled lines are re-emitted as plain text
// with injected codes, so escapes must be stripped before matching
const ANSI_CHUNK = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[a-zA-Z])/g;

// full-screen / cursor-control heuristics: when present, never touch the chunk
const FULLSCREEN_MARKERS = ["\x1b[?1049", "\x1b[H", "\x1b[2J", "\x1b[3J", "\x1b[6n"];

// leading OSC sequences (prompt-time cwd reports etc.) — preserved when a
// matched line is re-emitted as colored plain text, so shell-integration
// sequences riding on a highlighted line are never swallowed
const LEADING_OSC = /^(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))*/;

function stripAnsi(text: string): string {
  return text.replace(ANSI_CHUNK, "");
}

export { stripAnsi };

interface CompiledRule {
  regex: RegExp;
  rule: HighlightRule;
}

export class Highlighter {
  private enabled = true;
  private rules: CompiledRule[] = [];
  // one decoder per stream keeps UTF-8 sequences split across chunks intact;
  // every chunk passes through decode+encode so the emitted stream and the
  // decoder state never diverge
  private decoder = new TextDecoder("utf-8");
  private encoder = new TextEncoder();

  constructor(settings?: Partial<HighlightSettings>) {
    if (settings?.enabled !== undefined) this.enabled = settings.enabled;
    this.setRules(settings?.rules ?? DEFAULT_RULES);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  // styleCompleteLine: rule-color one COMPLETE plain-or-ANSI line the way the
  // streaming process() loop does — strip for matching, re-emit the colored
  // plain text when a rule hit, keep the original bytes (and any leading OSC)
  // when none did. Shared with the log viewer's beautifier stage, which owns
  // its own line splitting.
  styleCompleteLine(line: string): string {
    if (!this.enabled || this.rules.length === 0 || line.length > 4000) return line;
    const plain = stripAnsi(line);
    const styled = this.applyToLine(plain);
    if (styled === plain) return line;
    return (LEADING_OSC.exec(line)?.[0] ?? "") + styled;
  }

  // styleText: apply the rules to an arbitrary plain snippet (the log
  // beautifier feeds it the message column of a structured log line).
  // Respects the enabled flag, so the 着色 toggle silences both entry points.
  styleText(text: string): string {
    if (!this.enabled || this.rules.length === 0 || text.length > 4000) return text;
    return this.applyToLine(text);
  }

  setRules(rules: HighlightRule[]): void {
    this.rules = [];
    for (const rule of rules) {
      if (!rule.enabled || !rule.pattern) continue;
      try {
        this.rules.push({ rule, regex: new RegExp(rule.pattern, "gi") });
      } catch {
        // invalid pattern: skip the rule, the settings UI flags it instead
      }
    }
  }

  private applyToLine(text: string): string {
    for (const { rule, regex } of this.rules) {
      if (rule.mode === "line") {
        regex.lastIndex = 0;
        if (regex.test(text)) {
          const style = styleFor(rule.color);
          return style.start + text + style.end;
        }
        continue;
      }
      // segment mode: wrap every non-overlapping match, right to left so the
      // insertion indexes stay valid
      regex.lastIndex = 0;
      const ranges: [number, number][] = [];
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null) {
        if (match[0].length === 0) {
          regex.lastIndex += 1;
          continue;
        }
        ranges.push([match.index, match.index + match[0].length]);
      }
      for (let i = ranges.length - 1; i >= 0; i--) {
        const [start, end] = ranges[i];
        const style = styleFor(rule.color);
        text = text.slice(0, start) + style.start + text.slice(start, end) + style.end + text.slice(end);
      }
    }
    return text;
  }

  // process styles every line completed inside this chunk and passes the
  // trailing partial line through verbatim (interactive echo must never
  // wait for a newline that only the user's next keystroke will send).
  process(chunk: Uint8Array): Uint8Array {
    const text = this.decoder.decode(chunk, { stream: true });
    if (!this.enabled || this.rules.length === 0) {
      return this.encoder.encode(text);
    }
    if (FULLSCREEN_MARKERS.some((marker) => text.includes(marker))) {
      return this.encoder.encode(text);
    }
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline === -1) {
      return this.encoder.encode(text);
    }
    let out = "";
    for (const line of text.slice(0, lastNewline).split("\n")) {
      // very long lines skip styling inside styleCompleteLine: user-supplied
      // regexes can backtrack catastrophically and one huge line must never
      // freeze the UI thread
      out += this.styleCompleteLine(line) + "\n";
    }
    out += text.slice(lastNewline + 1);
    return this.encoder.encode(out);
  }
}
