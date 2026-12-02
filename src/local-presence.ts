import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { nativeRequest } from "./auth/keychain.js";
declare const MAILASTER_SEALED_WORKER: boolean | undefined;

export async function confirmLocalPresence(review: string): Promise<boolean> {
  if (typeof MAILASTER_SEALED_WORKER !== "undefined" && MAILASTER_SEALED_WORKER) {
    return nativeRequest<boolean>({ op: "confirm", review });
  }
  if (process.platform !== "darwin") throw new Error("MailAster approval requires a macOS user session.");
  const helper = fileURLToPath(new URL("./mailaster-approve", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [], { stdio: ["pipe", "ignore", "ignore"], env: { PATH: "/usr/bin:/bin" } });
    child.once("error", () => reject(new Error("The local approval component is unavailable. Rebuild or reinstall MailAster.")));
    child.stdin.on("error", (err) => { if ((err as NodeJS.ErrnoException).code !== "EPIPE") reject(err); });
    child.once("close", (code) => {
      if (code === 0 || code === 1) resolve(code === 0);
      else reject(new Error("macOS could not verify the account owner. Open a local user session and retry."));
    });
    child.stdin.end(review);
  });
}
