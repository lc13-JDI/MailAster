import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";

declare const MAILASTER_SEALED_WORKER: boolean | undefined;
const desktop = "/Applications/ChatGPT.app/Contents/";
const codex = desktop + "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const app = desktop + "MacOS/ChatGPT";
function parent(pid: number) {
  const line = execFileSync("/bin/ps", ["-p", String(pid), "-o", "ppid=,comm="], {
    encoding: "utf8",
    timeout: 2000,
  }).trim();
  const match = /^(\d+)\s+(.+)$/.exec(line);
  if (!match) throw Error("Unavailable parent");
  return { pid: Number(match[1]), path: match[2] };
}

// The MCP client name and its capabilities are self-reported. Check the actual
// launcher ancestry as well. A terminal, an SDK client or a standalone
// app-server cannot opt in by choosing an initialize payload.
export function desktopHost(): boolean {
  if (process.platform !== "darwin" || typeof MAILASTER_SEALED_WORKER === "undefined" || !MAILASTER_SEALED_WORKER)
    return false;
  try {
    const host = parent(parent(process.ppid).pid);
    if (host.path !== codex) return false;
    let outer = parent(host.pid);
    if (
      outer.path.startsWith(desktop + "Frameworks/Codex Framework.framework/") &&
      outer.path.endsWith("/MacOS/Codex (Aperitif)")
    )
      outer = parent(outer.pid);
    if (outer.path !== app) return false;
    for (const path of [app, codex])
      execFileSync(
        "/usr/bin/codesign",
        ["--verify", '-R=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"', path],
        { timeout: 10000, stdio: "ignore" },
      );
    return true;
  } catch {
    return false;
  }
}

// Implementations must verify the real host. A declared UI extension alone
// never enables delivery. Keep platform file dialogs outside mail providers.
export interface ReviewHost {
  trusted(): boolean;
  supportsUI(extensions?: Record<string, unknown>): boolean;
  chooseFile?(signal: AbortSignal): Promise<string | undefined>;
}

export const codexHost: ReviewHost = {
  trusted: desktopHost,
  supportsUI: (extensions) => !!extensions?.["io.modelcontextprotocol/ui"],
  async chooseFile(signal) {
    // Fixed system picker only. Never interpolate message data or a suggested path.
    const script =
      'try\nreturn POSIX path of (choose file with prompt "选择要添加到当前邮件的附件")\non error number -128\nreturn ""\nend try';
    const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-e", script], { signal, timeout: 120000 });
    const path = stdout.replace(/\n$/, "");
    if (!path) return;
    if (!isAbsolute(path) || /[\r\n]/.test(path)) throw Error("Invalid selection");
    return path;
  },
};
