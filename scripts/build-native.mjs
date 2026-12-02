import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, unlinkSync, copyFileSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { isBuiltin } from "node:module";
import { build } from "esbuild";
import { signNative } from "./sign-native.mjs";
import { buildPolicy, verifyWorker, verifyPublisherHost } from "./publisher-worker.mjs";

const [destination, option, ...extra] = process.argv.slice(2);
if (extra.length || (option && option !== "--worker-only")) throw Error("Usage: build-native.mjs [dist [--worker-only]]");
const output = resolve(destination ?? "dist");
if (process.platform === "darwin") {

  const version = JSON.parse(readFileSync("package.json", "utf8")).version;
  const result = await build({
    absWorkingDir: output,
    stdin: {
      contents: `import { run } from "./server.js"; run().catch(() => { console.error("MailAster startup or input error."); process.exitCode=1; });`,
      resolveDir: output, sourcefile: "mailaster-entry.js", loader: "js",
    },
    nodePaths: [resolve("node_modules")], platform: "node", target: "node22", format: "cjs",
    bundle: true, write: false, metafile: true, legalComments: "inline",
    define: { MAILASTER_SEALED_WORKER: "true", MAILASTER_BUNDLED_VERSION: JSON.stringify(version),
      "import.meta.url": JSON.stringify("file:///mailaster/server.js") },
    plugins: [{ name: "bound-imap-only", setup(builder) {
      builder.onResolve({ filter: /(?:^|\/)provider-factory\.js$/ }, () => ({ path: join(output, "auth/bound-provider.js") }));
    } }],
  });
  for (const entry of Object.values(result.metafile.outputs)) {
    for (const imported of entry.imports) if (imported.external && !isBuiltin(imported.path)) {
      throw new Error(`Worker has an external dependency: ${imported.path}`);
    }
  }
  const worker = result.outputFiles[0].contents;
  if (option === "--worker-only") {
    writeFileSync(join(output,"mailaster-worker.cjs"),worker);
    process.exit(0);
  }
  const {native, publisher} = buildPolicy();
  const signature = publisher && readFileSync(publisher.signaturePath);
  if (publisher) verifyWorker(worker,signature,publisher);
  const verification = publisher ? "-DMAILASTER_PUBLISHER_POINT=" + Array.from(publisher.point).join(",") :
    '-DWORKER_SHA256="' + createHash("sha256").update(worker).digest("hex") + '"';
  const signed = spawnSync("/usr/bin/codesign", ["-d", "--verbose=3", process.execPath], { encoding: "utf8" });
  const metadata = signed.stderr;
  const cdhash = /^CDHash=([a-f0-9]{40})$/m.exec(metadata)?.[1];
  if (!process.version.startsWith("v22.") || !cdhash || !metadata.includes("TeamIdentifier=HX7739G8FX") || !metadata.includes("(runtime)")) {
    throw new Error("Build the credential worker with an official hardened Node.js 22 distribution.");
  }
  const temporary = mkdtempSync(join(output, ".native-build-"));
  try {
    const launcher = join(temporary, "mailaster");
    if (publisher?.host) {
      copyFileSync(publisher.host,launcher);
    } else {
      execFileSync("/usr/bin/clang", ["-fobjc-arc", "-framework", "Cocoa", "-framework", "Security",
        "-framework", "LocalAuthentication", "-DMAILASTER_LAUNCHER", verification, `-DNODE_CDHASH="${cdhash}"`,
        "native/launcher.m", "native/keychain.m", "native/approve.m", "-o", launcher], { stdio: "inherit" });
      signNative(launcher, native);
    }
    writeFileSync(join(temporary, "mailaster-worker.cjs"), worker);
    const sidecar = "mailaster-worker.sig";
    if (publisher) {
      verifyPublisherHost(launcher,publisher);
      writeFileSync(join(temporary,sidecar),signature);
      if (publisher.host) execFileSync(launcher,["--help"],{
        cwd:temporary,env:{PATH:"/usr/bin:/bin",MAILASTER_NODE:process.execPath,MAILASTER_CONFIG_DIR:temporary,MAILASTER_LOG_DIR:temporary},
        timeout:20000,stdio:"pipe"});
      renameSync(join(temporary,sidecar),join(output,sidecar));
    } else if (existsSync(join(output,sidecar))) unlinkSync(join(output,sidecar));
    renameSync(join(temporary, "mailaster-worker.cjs"), join(output, "mailaster-worker.cjs"));
    renameSync(launcher, join(output, "mailaster"));
    console.log("MailAster native signature: " + native.mode + (publisher ? ", pinned P-256 worker publisher" : ""));
  } finally { rmSync(temporary, { recursive:true, force:true }); }
  execFileSync("/usr/bin/clang", ["-fobjc-arc", "-framework", "Cocoa", "-framework", "LocalAuthentication",
    "native/approve.m", "-o", join(output, "mailaster-approve")], { stdio: "inherit" });

  // The previous development build produced a raw Keychain helper here.
  // Remove only this obsolete build output, never a Keychain item.
  const legacy = join(output, "mailaster-keychain");
  if (existsSync(legacy)) unlinkSync(legacy);
  const { writeWorkerNotices } = await import("./worker-notices.mjs");
  await writeWorkerNotices(result.metafile, join(output, "mailaster-worker-notices.txt"), output);
}
