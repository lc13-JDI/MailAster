import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// The server is spawned inside the harness's controlling-terminal process
// group, so terminal job-control signals (SIGHUP on terminal hangup, SIGINT on
// Ctrl-C) reach it as collateral when Jean detaches zellij, closes the
// terminal, or interrupts Claude. Exiting on those is what made the server
// "keep disconnecting" mid-session. It must stay alive on SIGHUP/SIGINT, treat
// SIGTERM as a soft request that only counts once the pipe is gone, and shut
// down on the harness's authoritative signal: stdin EOF.

let isolated: string;
beforeAll(() => { isolated = mkdtempSync(join(tmpdir(), "mailaster-signals-")); });
afterAll(() => rmSync(isolated, { recursive: true, force: true }));

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "server.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (p: ChildProcess) => p.exitCode === null && p.signalCode === null;

// The signal handlers install at module load, before main() logs this line, so
// waiting for it (rather than a fixed sleep) means a cold start after a build
// can't receive the signal before the handlers exist.
async function startServer(): Promise<ChildProcess> {
  const p = spawn(process.execPath, [SERVER], { stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, MAILASTER_CONFIG_DIR: isolated, MAILASTER_LOG_DIR: isolated } });
  await new Promise<void>((resolve, reject) => {
    let log = "";
    const timer = setTimeout(() => reject(new Error("server did not start within 4s")), 4000);
    p.stderr!.on("data", (chunk) => {
      log += chunk;
      if (log.includes("server running on stdio")) {
        clearTimeout(timer);
        resolve();
      }
    });
    p.on("exit", () => {
      clearTimeout(timer);
      reject(new Error("server exited during startup"));
    });
  });
  return p;
}

describe("signal resilience", () => {
  it("keeps malformed stdio payloads out of diagnostics", async () => {
    const child = await startServer();
    const marker = "SYNTHETIC_PRIVATE_INPUT";
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += chunk; });
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.stdin!.end(marker + "\n");
    await exited;
    const log = readFileSync(join(isolated, "debug.log"), "utf8");
    expect(log).toContain("transport-error");
    expect([log, stderr].some(output => output.includes(marker.slice(0,10)))).toBe(false);
  });

  it("ignores SIGHUP and keeps serving", async () => {
    const p = await startServer();
    try {
      p.kill("SIGHUP");
      await sleep(300);
      expect(alive(p)).toBe(true);
    } finally {
      p.kill("SIGKILL");
    }
  }, 5000);

  it("ignores SIGINT and keeps serving", async () => {
    const p = await startServer();
    try {
      p.kill("SIGINT");
      await sleep(300);
      expect(alive(p)).toBe(true);
    } finally {
      p.kill("SIGKILL");
    }
  }, 5000);

  it("keeps serving on SIGTERM while the pipe is still open", async () => {
    const p = await startServer();
    try {
      p.kill("SIGTERM");
      await sleep(2500); // past the 2s grace window
      expect(alive(p)).toBe(true);
    } finally {
      p.kill("SIGKILL");
    }
  }, 6000);

  it("exits cleanly on SIGTERM once stdin is closed", async () => {
    const p = await startServer();
    const exited = new Promise<number | null>((res) => p.on("exit", (code) => res(code)));
    p.kill("SIGTERM");
    p.stdin?.end();
    const code = await exited;
    expect(code).toBe(0);
  }, 6000);

  it("exits when stdin closes (harness gone)", async () => {
    const p = await startServer();
    const exited = new Promise<number | null>((res) => p.on("exit", (code) => res(code)));
    p.stdin?.end(); // EOF on stdin is the harness's primary shutdown signal
    const code = await exited;
    expect(code).toBe(0);
  }, 5000);
});
