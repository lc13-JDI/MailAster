import { connect } from "node:tls";
import { sendLimits, type SendLimits } from "../security/attachment-limits.js";
import type { Preset } from "./presets.js";

// The caller supplies only the verified preset's implicit-TLS endpoint.
// Do not log in, identify a recipient, or probe by submitting a message.
export function advertisedSize(reply: string): number | undefined {
  const sizes = reply
    .split("\r\n")
    .slice(1)
    .flatMap((line) => {
      const m = /^250[ -]SIZE[ \t]+(\d+)[ \t]*$/i.exec(line);
      const n = Number(m?.[1]);
      return Number.isSafeInteger(n) && n > 0 ? [n] : [];
    });
  return sizes.length ? Math.min(...sizes) : undefined;
}

function querySize(host: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const socket = connect({ host, port: 465, servername: host, rejectUnauthorized: true });
    const timer = setTimeout(() => finish(), 4000);
    let greeting = true,
      response = "",
      done = false;
    function finish(size?: number) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(size);
    }
    socket.once("error", () => finish());
    socket.once("close", () => finish());
    socket.on("data", (bytes) => {
      response += bytes.toString("latin1");
      if (response.length > 16384) return finish();
      if (!response.endsWith("\r\n")) return;
      const last = response.trimEnd().split("\r\n").at(-1)!;
      if (/^\d{3}-/.test(last)) return;
      if (!greeting) return finish(/^250 /.test(last) ? advertisedSize(response) : undefined);
      if (!/^220 /.test(last)) return finish();
      greeting = false;
      response = "";
      socket.write("EHLO localhost\r\n");
    });
  });
}

export function smtpLimits(preset: Preset, host: string, query = querySize) {
  let expires = 0;
  let current: Promise<SendLimits> | undefined;
  return () => {
    if (!current || Date.now() >= expires) {
      expires = Date.now() + 5 * 60_000;
      current = query(host).then(
        (size) => sendLimits(preset, size),
        () => sendLimits(preset),
      );
    }
    return current;
  };
}
