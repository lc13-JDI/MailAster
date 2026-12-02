import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

function original(path) {
  return readFileSync(path, "utf8").trimEnd();
}

export function writeWorkerNotices(metafile, outputFile, inputBase = process.cwd()) {
  const lock = JSON.parse(original("package-lock.json")).packages;
  const packages = new Map();
  for (const path of Object.keys(metafile.inputs)) {
    const local = relative(process.cwd(), resolve(inputBase, path)).split(sep).join("/");
    const match = /^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(local);
    if (!match) continue;
    const dir = match[1];
    const pkg = JSON.parse(original(join(dir, "package.json")));
    if (!lock[dir] || pkg.version !== lock[dir].version) throw new Error("Bundled dependency differs from lockfile: " + dir);
    packages.set(dir, pkg);
  }
  if (!packages.size) throw new Error("No worker dependency inputs were recorded.");
  const sections = ["MailAster worker · bundled third-party notices", "Upstream MailAster source base: jgalea/mailbox-mcp. See the included root LICENSE."];
  for (const [dir, pkg] of [...packages].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    const files = readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() &&
      /^(?:licen[cs]e|copying|copyright|notices?|third[-_]?party[-_]?notices?)(?:[.-]|$)/i.test(f.name)).map(f => f.name).sort();
    const chosen = pkg.name === "@zone-eu/mailsplit" ? ["LICENSE.MIT"] : files;
    if (!chosen.length) throw new Error("Provide the missing distribution notice for " + pkg.name);
    sections.push(pkg.name + "@" + pkg.version, ...chosen.map(f => f + "\n" + original(join(dir, f))));
    if (pkg.name === "iconv-lite") {
      sections.push("Encoding maps from Unicode (https://www.unicode.org/Public/MAPPINGS/) and WHATWG (https://encoding.spec.whatwg.org/). iconv-lite distributes derived lookup tables.",
        original("scripts/licenses/unicode-data.txt"), original("scripts/licenses/whatwg-encoding.txt"));
    }
    if (pkg.name === "nodemailer") {
      const header = original(join(dir, "lib/punycode/index.js")).match(/^\/\*([\s\S]*?)\*\//)?.[1];
      if (!header?.includes("Copyright Mathias Bynens")) throw new Error("Review the vendored Punycode notice.");
      sections.push("Nodemailer · lib/punycode", header.trim());
    }
    if (pkg.name === "encoding-japanese") {
      const notice = original(join(dir, "src/util.js")).match(/\/\* Copyright \(C\) 1999 Masanao Izumo[\s\S]*?\*\//)?.[0];
      if (!notice) throw new Error("Review the encoding-japanese Base64 notice.");
      sections.push("encoding-japanese · Base64", notice);
    }
  }
  writeFileSync(outputFile, sections.join("\n\n") + "\n");
  return packages.size;
}
