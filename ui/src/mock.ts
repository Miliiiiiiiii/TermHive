// Host-free preview harness: when the UI is opened outside DBX (plain static
// server during development), a mock bridge keeps every view functional —
// a tiny in-memory shell answers terminal input and a fake tree answers fs
// calls. It also injects the dev host's theme tokens so the preview matches
// the unified DBX look. Production always provides the real bridge, so this
// never runs there.
import type { DirEntry } from "./rpc";

type BinaryHandler = (message: { channel: string; data: Uint8Array }) => void;
type EventHandler = (message: { method: string; params?: any }) => void;

// Token sets mirror what the DBX dev host injects into plugin frames.
const themeTokens = {
  dark: {
    "--color-background": "#18181b",
    "--color-foreground": "#f4f4f5",
    "--color-card": "#1b1b1f",
    "--color-card-foreground": "#f4f4f5",
    "--color-muted": "#27272a",
    "--color-muted-foreground": "#a1a1aa",
    "--color-border": "#3f3f46",
    "--color-input": "#3f3f46",
    "--color-ring": "#71717a",
    "--color-primary": "#60a5fa",
    "--color-primary-foreground": "#18181b",
    "--color-destructive": "#f3625f",
    "--color-destructive-foreground": "#18181b",
    "--radius-md": "6px",
    "--radius-lg": "8px",
  },
  light: {
    "--color-background": "#ffffff",
    "--color-foreground": "#27272a",
    "--color-card": "#ffffff",
    "--color-card-foreground": "#27272a",
    "--color-muted": "#f4f4f5",
    "--color-muted-foreground": "#71717a",
    "--color-border": "#e4e4e7",
    "--color-input": "#e4e4e7",
    "--color-ring": "#93c5fd",
    "--color-primary": "#2563eb",
    "--color-primary-foreground": "#ffffff",
    "--color-destructive": "#e7000b",
    "--color-destructive-foreground": "#ffffff",
    "--radius-md": "6px",
    "--radius-lg": "8px",
  },
} as const;

function applyPreviewTheme(): void {
  const appearance = new URLSearchParams(location.search).get("theme") === "light" ? "light" : "dark";
  document.documentElement.dataset.dbxTheme = appearance;
  for (const [name, value] of Object.entries(themeTokens[appearance])) {
    document.documentElement.style.setProperty(name, value);
  }
}

const files = new Map<string, string>([
  ["readme.md", "# server readme\n"],
  ["app.log", "2026-10-26 10:00:01 service started\n".repeat(200)],
  ["backup.tar.gz", "\0".repeat(4_200_000)],
]);
let cwd = "/var/www";

function entries(): DirEntry[] {
  const list: DirEntry[] = [
    { name: "..", size: 0, isDir: true, isSymlink: false, modTime: Date.now() - 86_400_000 },
    { name: "logs", size: 0, isDir: true, isSymlink: false, modTime: Date.now() - 3_600_000 },
    { name: "releases", size: 0, isDir: true, isSymlink: false, modTime: Date.now() - 7200_000 },
  ];
  for (const [name, content] of files) {
    list.push({ name, size: content.length, isDir: false, isSymlink: false, modTime: Date.now() - 600_000 });
  }
  return list;
}

export function installMockBridge(context: Record<string, unknown>): void {
  applyPreviewTheme();
  const binaryHandlers = new Set<BinaryHandler>();
  const eventHandlers = new Set<EventHandler>();
  let history = "";
  let counter = 0;
  let mockClipboard = "";
  const stored: Record<string, unknown> = {};
  const encoder = new TextEncoder();
  const push = (channel: string, data: string | Uint8Array): void => {
    binaryHandlers.forEach((handler) =>
      handler({ channel, data: typeof data === "string" ? encoder.encode(data) : data }),
    );
  };

  const demo = {
    connectionId: "c-demo",
    shellId: "sh-demo",
    kind: "ssh",
    name: "demo-web-01",
    host: "203.0.113.10",
    username: "deploy",
  };
  let shellCounter = 0;

  const mock = {
    ready: Promise.resolve({}),
    context,
    locale: "zh-CN",
    theme: { appearance: document.documentElement.dataset.dbxTheme },
    invoke: async (method: string, params: any = {}) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      switch (method) {
        case "connection/ensure":
          return { ...demo };
        case "connection/credentials":
          return {
            connectionId: demo.connectionId,
            method: "password",
            password: "demo-pass",
            keyPath: "",
            passphrase: "",
          };
        case "session/newShell":
          shellCounter += 1;
          return { ...demo, shellId: `sh-demo-${shellCounter}` };
        case "connection/list":
          return {
            connections: [
              {
                connectionId: "c-demo-2",
                name: "demo-web-02",
                host: "10.0.0.22",
                port: 22,
                username: "deploy",
              },
            ],
          };
        case "settings/get":
          return { settings: stored };
        case "settings/put":
          // like the real sidecar: merge, then tell every surface
          Object.assign(stored, (params.settings ?? {}) as Record<string, unknown>);
          eventHandlers.forEach((handler) =>
            handler({ method: "settings.changed", params: { settings: { ...stored } } }),
          );
          return { ok: true };
        case "session/shells":
          return [{ ...demo, closed: false, createdAt: Date.now(), primary: true }];
        case "session/attach":
          return { shellId: params.shellId, closed: false };
        case "session/resize":
        case "session/close":
          return { ok: true };
        case "fs/home":
          return { path: cwd };
        case "fs/list":
          return { path: params.path, entries: entries() };
        case "fs/stat":
          return entries().find((entry) => entry.name === params.path.split("/").pop()) ?? null;
        case "fs/mkdir":
        case "fs/mkdirAll":
        case "fs/remove":
        case "fs/rename":
          return { ok: true };
        case "fs/read":
          return {
            contentBase64: btoa("demo-file-content\nline-2\n"),
            size: 24,
            offset: 0,
            limit: 24,
            windowed: false,
            encoding: "utf-8",
          };
        case "fs/write":
          return { ok: true };
        case "transfer/startUpload":
          return { transferId: "t-demo-" + ++counter };
        case "transfer/startDownload":
          return { transferId: "t-demo-" + ++counter, size: 1024 };
        case "transfer/ready": {
          // preview download demo: once the UI's listeners are registered,
          // pump the promised bytes and finish, so the queue row walks
          // through active → done (and the auto-close fade after it)
          const id = String(params.transferId || "");
          setTimeout(() => {
            for (let i = 0; i < 4; i++) push(`down/${id}`, "A".repeat(256));
            eventHandlers.forEach((handler) =>
              handler({ method: "transfer.done", params: { transferId: id, ok: true } }),
            );
          }, 200);
          return { ok: true };
        }
        case "tail/start":
          return { taskId: "fw-demo" };
        case "tail/ready":
          // a taste of live follow in preview mode: a burst shaped like the
          // real-world logs the beautifier targets — ccs-style
          // `ts LEVEL [thread] -class:` entries with a fat single-line JSON
          // DEBUG payload, a WARN, and an ERROR with a stack trace
          setTimeout(() => {
            const json = `{"accountList":[{"id":1001,"name":"ACCT-1001","balance":12345.67},{"id":1002,"name":"ACCT-1002","balance":842.1},{"id":1003,"name":"ACCT-1003","balance":99011.02},{"id":1004,"name":"ACCT-1004","balance":5230.45},{"id":1005,"name":"ACCT-1005","balance":71.88},{"id":1006,"name":"ACCT-1006","balance":4096},{"id":1007,"name":"ACCT-1007","balance":558.23},{"id":1008,"name":"ACCT-1008","balance":88001.94}],"total":9068,"elapsed":"812ms"}`;
            const lines = [
              "[demo] service started, following app.log",
              `2026-11-02 12:00:00.998 DEBUG [http-nio-9320-exec-3] -c.f.s.AccountController:${json}`,
              "2026-11-02 12:00:01.001 INFO  [http-nio-9320-exec-3] -c.f.s.AccountController: queryAccounts served in 812ms",
              "2026-11-02 12:00:02.120 WARN  [pool-2-thread-1] -c.f.d.HealthChecker: redis latency 3.2s exceeds threshold (2s)",
              "2026-11-02 12:00:03.301 ERROR [http-nio-9320-exec-5] -c.f.s.TradeController: trade submit failed",
              'java.lang.NullPointerException: Cannot invoke "Trade.getAccount()" because "trade" is null',
              "    at com.finpss.ccs.trade.TradeService.submit(TradeService.java:184)",
              "    at com.finpss.ccs.trade.TradeController.submit(TradeController.java:92)",
              "    at java.base/jdk.internal.reflect.Method.invoke(Method.java:568)",
              "2026-11-02 12:00:04.305 INFO  [main] -c.f.s.Booter: shutdown hook registered",
            ];
            let tick = 0;
            const timer = window.setInterval(() => {
              // LF-only on purpose: real Linux log files carry no CR — this
              // is the exact shape that used to staircase before convertEol
              push("tail/fw-demo", `${lines[tick]}\n`);
              tick += 1;
              if (tick >= lines.length) window.clearInterval(timer);
            }, 350);
          }, 250);
          return { ok: true };
        case "tail/stop":
          return { ok: true };
        default:
          throw new Error(`mock: ${method} not implemented`);
      }
    },
    request: async (method: string) => {
      if (method === "host.getContext") return context;
      throw new Error(`mock request: ${method}`);
    },
    notify: async (method: string, params: any = {}) => {
      // preview demos ride on the tail/ready and transfer/ready notifications
      if (method === "tail/ready" || method === "transfer/ready") {
        return mock.invoke(method, params);
      }
      return null;
    },
    sendBinary: async (channel: string, data: Uint8Array | string) => {
      const [prefix] = channel.split("/");
      if (prefix === "term") {
        const text = typeof data === "string" ? data : new TextDecoder().decode(data);
        history += text;
        push(channel, text);
        if (text.endsWith("\r")) {
          const command = history.trim();
          history = "";
          const reply = runCommand(command);
          setTimeout(() => push(channel, reply), 120);
        }
      }
    },
    onBinary: (handler: BinaryHandler) => {
      binaryHandlers.add(handler);
      return () => binaryHandlers.delete(handler);
    },
    onEvent: (handler: EventHandler) => {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },
    onContext: () => () => undefined,
    onInit: (handler: EventHandler) => {
      handler(context as any);
      return () => undefined;
    },
    // mirror the real bridge: writes land on the (mock) system clipboard, the
    // capability flag advertises scripted reads, and copy/clipboard.writeText
    // are one and the same channel
    capabilities: { clipboardRead: true, clipboardWrite: true },
    copy: async (text: string) => {
      mockClipboard = text;
    },
    clipboard: {
      writeText: async (text: string) => {
        mockClipboard = text;
      },
      readText: async () => mockClipboard,
    },
    setTitle: async () => undefined,
    closeWorkbench: async () => undefined,
    encodeBase64: (data: Uint8Array) => btoa(String.fromCharCode(...data)),
    decodeBase64: (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
  };

  function runCommand(command: string): string {
    const [name, ...args] = command.trim().split(/\s+/);
    switch (name) {
      case "":
        return "\r\n";
      case "ls":
        return entries().map((entry) => (entry.isDir ? entry.name + "/" : entry.name)).join("    ") + "\r\n";
      case "pwd":
        return cwd + "\r\n";
      case "whoami":
        return "deploy\r\n";
      case "echo":
        return args.join(" ") + "\r\n";
      case "clear":
        return "\x1b[2J\x1b[H";
      case "uname":
        return "Linux demo-web-01 6.1.0 #1 SMP x86_64 GNU/Linux\r\n";
      default:
        return `${name}: command not found\r\n`;
    }
  }

  (window as any).dbxPlugin = mock;

  // greet like a real login
  setTimeout(() => {
    const greeting =
      "Last login: Sun Oct 26 10:02:11 2026 from 192.168.31.124\r\n" +
      "\x1b[1;32mdeploy@demo-web-01\x1b[0m:\x1b[1;34m/var/www\x1b[0m$ ";
    binaryHandlers.forEach((handler) =>
      handler({ channel: "term/sh-demo", data: encoder.encode(greeting) }),
    );
  }, 300);
}
