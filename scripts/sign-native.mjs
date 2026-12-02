// node scripts/sign-native.mjs sign|verify <launcher>
// MAILASTER_SIGN_MODE: adhoc (default), developer-id, apple-development, local.
// Stable modes require MAILASTER_SIGN_IDENTITY (exact leaf SHA-1). Apple modes
// also require MAILASTER_SIGN_TEAM_ID; local requires MAILASTER_SIGN_CERT_SHA256.
// MAILASTER_SIGN_KEYCHAIN optionally selects a specific signing keychain.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const identifier = "io.github.lc13-jdi.mailaster";
const codesign = "/usr/bin/codesign";

export function signingPolicy(env = process.env) {
  const mode = env.MAILASTER_SIGN_MODE ?? "adhoc";
  const identity = env.MAILASTER_SIGN_IDENTITY;
  const teamId = env.MAILASTER_SIGN_TEAM_ID;
  const certSha256 = env.MAILASTER_SIGN_CERT_SHA256;
  const keychain = env.MAILASTER_SIGN_KEYCHAIN;
  if (mode === "adhoc" && [identity, teamId, certSha256, keychain].every(v => v === undefined)) return { mode };
  if (!["developer-id", "apple-development", "local"].includes(mode) || !/^[0-9a-f]{40}$/i.test(identity ?? "") ||
      (keychain !== undefined && !isAbsolute(keychain))) throw Error("Select a stable signing mode and its exact certificate fingerprint.");
  const product = 'identifier "' + identifier + '"';
  if (mode === "local") {
    if (teamId !== undefined || !/^[0-9a-f]{64}$/i.test(certSha256 ?? "")) throw Error("Local signing requires the pinned SHA-256 of its self-signed certificate.");
    return { mode, identity:identity.toLowerCase(), certSha256:certSha256.toLowerCase(), keychain,
      requirement:product + ' and certificate leaf = H"' + identity.toLowerCase() + '"' };
  }
  if (certSha256 !== undefined || !/^[A-Z0-9]{10}$/.test(teamId ?? "")) throw Error("Apple signing requires the ten-character Team ID.");
  const [ca, leaf] = mode === "developer-id" ? ["2.6", "1.13"] : ["2.1", "1.12"];
  let requirement = product + ' and anchor apple generic and certificate leaf[subject.OU] = "' + teamId +
    '" and certificate 1[field.1.2.840.113635.100.6.' + ca + '] exists and certificate leaf[field.1.2.840.113635.100.6.' + leaf + '] exists';
  // Apple WWDR CPS section 4.11.23 identifies the unified Apple Development
  // certificate by both development extensions. The Mac-only legacy one has 1.12.
  if (mode === "apple-development") requirement += " and certificate leaf[field.1.2.840.113635.100.6.1.2] exists";
  return { mode, identity:identity.toLowerCase(), teamId, keychain, requirement };
}

export function verifyNative(binary, policy) {
  const path = resolve(binary);
  const verification = ["--verify", "--strict"];
  if (policy.requirement) verification.push("-R", "=" + policy.requirement);
  execFileSync(codesign, [...verification, path], {stdio:"pipe"});
  const info = spawnSync(codesign, ["--display", "--verbose=3", "-r-", path], {encoding:"utf8"});
  const meta = info.stderr ?? "";
  if (info.status !== 0 || !meta.split("\n").includes("Identifier="+identifier) ||
      !/^CodeDirectory .* flags=0x[0-9a-f]+\((?:[^)]*,)?runtime(?:,[^)]*)?\)/m.test(meta)) throw Error("Unexpected launcher identifier or hardened runtime.");
  if (policy.mode === "adhoc") {
    if (!/^Signature=adhoc$/m.test(meta) || !/^# designated => cdhash H"[a-f0-9]{40}"$/i.test(info.stdout.trim())) throw Error("Expected a build-specific ad-hoc signature.");
    return {mode:policy.mode, identifier};
  }
  const designated = execFileSync("/usr/bin/csreq", ["-r", "=designated => " + policy.requirement, "-t"], {encoding:"utf8"}).trim();
  if (info.stdout.trim() !== designated || /^Signature=adhoc$/m.test(meta) ||
      (policy.teamId && !meta.split("\n").includes("TeamIdentifier="+policy.teamId))) throw Error("The signature has a different Team ID or designated requirement.");
  const directory = mkdtempSync(join(tmpdir(),"mailaster-sign-cert-"));
  try {
    const prefix = join(directory,"cert");
    execFileSync(codesign, ["--display", "--extract-certificates="+prefix, path], {stdio:"pipe"});
    const leaf = readFileSync(prefix+"0");
    if (createHash("sha1").update(leaf).digest("hex") !== policy.identity) throw Error("Signature used a different certificate.");
    if (policy.mode === "local") {
      const certificate = new X509Certificate(leaf);
      if (createHash("sha256").update(leaf).digest("hex") !== policy.certSha256 ||
          certificate.ca || certificate.subject !== certificate.issuer ||
          !certificate.verify(certificate.publicKey)) throw Error("Wrong local self-signed leaf certificate.");
    }
  } finally { rmSync(directory,{recursive:true,force:true}); }
  return {mode:policy.mode, identifier, ...(policy.teamId ? {teamId:policy.teamId} : {certSha256:policy.certSha256}), designatedRequirement:designated};
}

export function signNative(binary, policy) {
  const path = resolve(binary);
  const staging = mkdtempSync(join(dirname(path),".mailaster-sign-"));
  try {
    const file = join(staging,"mailaster");
    copyFileSync(path,file);
    const args = ["--force", "--sign", policy.identity ?? "-", "--options", "runtime", "--identifier", identifier];
    if (policy.requirement) args.push("--requirements", "=designated => " + policy.requirement);
    if (policy.keychain) args.push("--keychain", policy.keychain);
    if (policy.mode === "local") args.push("--timestamp=none");
    execFileSync(codesign, [...args,file], {stdio:"pipe"});
    const signature = verifyNative(file,policy);
    renameSync(file,path);
    return signature;
  } finally { rmSync(staging,{recursive:true,force:true}); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, binary, ...other] = process.argv.slice(2);
  try {
    if (!["sign","verify"].includes(command) || !binary || other.length) throw Error("Usage: sign-native.mjs sign|verify <native launcher>");
    const verify = command === "verify" ? verifyNative : signNative;
    console.log(JSON.stringify(verify(binary,signingPolicy())));
  } catch (err) { console.error(err.message); process.exitCode=1; }
}
