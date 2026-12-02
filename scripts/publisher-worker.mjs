// The publisher's private key is held separately. Build inputs contain only the
// public SPKI, a detached DER signature, and optionally an already registered host.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { signingPolicy, verifyNative } from "./sign-native.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function buildPolicy(env = process.env) {
  const input = env.MAILASTER_PUBLISHER_PUBLIC_KEY;
  const signaturePath = env.MAILASTER_WORKER_SIGNATURE;
  const host = env.MAILASTER_PUBLISHER_HOST;
  const hostSha256 = env.MAILASTER_PUBLISHER_HOST_SHA256;
  if (env.MAILASTER_SIGN_MODE !== "local-publisher") {
    if ([input,signaturePath,host,hostSha256].some(v=>v!==undefined)) throw Error("Select local-publisher to use worker signature inputs.");
    return { native:signingPolicy(env) };
  }
  const native = signingPolicy({...env,MAILASTER_SIGN_MODE:"adhoc"});
  if (!input || !signaturePath || !isAbsolute(signaturePath)) throw Error("Provide the P-256 public key and the absolute path to the signed worker's DER signature.");
  if ((host!==undefined || hostSha256!==undefined) &&
      !(host && isAbsolute(host) && /^[0-9a-f]{64}$/i.test(hostSha256??""))) throw Error("Provide both the absolute registered host path and its exact SHA-256.");
  const pem = isAbsolute(input) ? readFileSync(input,"utf8") : input;
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----(?:\r?\n)?$/.test(pem)) throw Error("Expected one public SPKI PEM.");
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType!=="ec" || key.asymmetricKeyDetails.namedCurve!=="prime256v1") throw Error("The publisher key must use P-256.");
  const {x,y} = key.export({format:"jwk"});
  const point = Buffer.concat([Buffer.from([4]),Buffer.from(x,"base64url"),Buffer.from(y,"base64url")]);
  if (point.length!==65) throw Error("Invalid P-256 public point.");
  return {native, publisher:{key,point,signaturePath,host,hostSha256:hostSha256?.toLowerCase(),
    spkiSha256:sha256(key.export({type:"spki",format:"der"}))}};
}

export function verifyWorker(worker,signature,publisher) {
  if (!worker.length || worker.length>128*1024*1024 || signature.length<8 || signature.length>72 ||
      !verify("sha256",worker,publisher.key,signature)) throw Error("The detached signature does not match the worker and pinned publisher.");
}

export function verifyPublisherHost(path, publisher) {
  const bytes = readFileSync(path);
  const hash = sha256(bytes);
  const marker = Buffer.concat([Buffer.from("MailAster P256 publisher v1\0"),publisher.point]);
  if ((publisher.hostSha256 && publisher.hostSha256!==hash) || bytes.indexOf(marker)<0) throw Error("Wrong registered host or embedded publisher key.");
  const native = verifyNative(path,{mode:"adhoc"});
  return {...native, workerVerification:"local-publisher", publisherSpkiSha256:publisher.spkiSha256, launcherSha256:hash};
}
