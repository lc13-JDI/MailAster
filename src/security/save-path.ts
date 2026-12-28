import { MAX_DOWNLOAD_BYTES } from "./attachment-limits.js";
import { resolve, dirname, join, basename, sep, isAbsolute } from "node:path";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, unlinkSync, writeSync, fsyncSync, linkSync, readSync, rmdirSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { validateAttachmentPath } from "./validation.js";
import { homedir } from "node:os";

export const DEFAULT_DOWNLOAD_DIR = join(homedir(), "Downloads", "mailaster");

export const ALLOWED_BASE_DIRS = [
  DEFAULT_DOWNLOAD_DIR,
  "/tmp",
];

/**
 * Resolve a path's canonical form, walking up to the deepest existing
 * ancestor so symlinks like macOS's `/tmp -> /private/tmp` are followed even
 * when the target path itself has not been created yet. The native realpath
 * also returns the on-disk spelling, where the JavaScript one keeps whatever
 * case the caller typed.
 */
export function canonicalize(path: string): string {
  const absolute = resolve(path);
  let probe = absolute;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return absolute;
    probe = parent;
  }
  const realBase = realpathSync.native(probe);
  return probe === absolute ? realBase : join(realBase, absolute.slice(probe.length));
}

// Whether `target` is `base` or sits below it. Canonicalize both before
// comparing. When the base exists its device and inode are checked against every
// existing ancestor of the target, which holds regardless of how a particular
// volume treats case.
export function pathIsInside(target: string, base: string): boolean {
  const t = canonicalize(target);
  const b = canonicalize(base);
  if (t === b || t.startsWith(b.endsWith(sep) ? b : b + sep)) return true;
  let baseStat;
  try {
    baseStat = statSync(b);
  } catch {
    return false;
  }
  let probe = t;
  while (true) {
    try {
      const s = statSync(probe);
      if (s.dev === baseStat.dev && s.ino === baseStat.ino) return true;
    } catch {
      // Not created yet; keep walking up.
    }
    const parent = dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
}

// The config and log directories hold credentials, the approval queue and the
// send log. Nothing the model can call may write there, whatever the save
// allowlist says: a downloaded attachment named accounts.json or sends.jsonl
// would otherwise rewrite the guards.
export function protectedDirs(): string[] {
  const home = join(homedir(), ".mailaster");
  return [process.env.MAILASTER_CONFIG_DIR || home, process.env.MAILASTER_LOG_DIR || home];
}

export function isInsideProtectedDir(path: string): boolean {
  return protectedDirs().some((base) => pathIsInside(path, base));
}

/** Checks a save directory and returns its canonical form, which is the only form callers may write to. */
export function validateSavePath(dir: string, allowed = ALLOWED_BASE_DIRS): string {
  const resolved = canonicalize(dir);
  if (isInsideProtectedDir(resolved)) {
    throw new Error(`Save directory "${dir}" is inside the mailaster config or log directory, which holds credentials and safety state. Refusing to write there.`);
  }
  if (!allowed.some((base) => pathIsInside(resolved, base))) {
    throw new Error(
      `Save directory "${dir}" is not allowed. ` +
      `Permitted locations: ${allowed.join(", ")}`
    );
  }
  return resolved;
}

function currentDirOrHome(): string {
  try {
    return process.cwd();
  } catch {
    return homedir();
  }
}

// Node has no openat, so the process changes into the validated directory and
// opens the file by its bare name. The working directory is held by inode, so
// a directory component swapped for a symlink after the chdir cannot redirect
// the open. Where the held directory really is comes from the kernel through
// realpath("."), checked before the open and again after it.
function openInPinnedDir(finalDir: string, name: string, beforeOpen?: () => void): number {
  const assertPinned = () => {
    let real: string;
    try {
      real = realpathSync.native(".");
    } catch {
      throw new Error(`Refusing to write ${join(finalDir, name)}: the directory was removed while saving.`);
    }
    if (real !== finalDir) {
      throw new Error(`Refusing to write ${join(finalDir, name)}: the directory moved to ${real} while saving.`);
    }
  };
  assertPinned();
  beforeOpen?.();
  let fd: number;
  let created = true;
  try {
    fd = openSync(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    created = false;
    fd = openSync(name, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Refusing to write ${join(finalDir, name)}: not a regular file.`);
    assertPinned();
  } catch (err) {
    closeSync(fd);
    if (created) {
      try {
        unlinkSync(name);
      } catch {
        // Already gone with its directory.
      }
    }
    throw err;
  }
  return fd;
}

// The one way tool output reaches disk. The directory is validated, created,
// then validated again in its now-existing canonical form. The file is opened
// by name inside that directory held as the working directory, with
// O_NOFOLLOW so a symlink planted under the final name is refused, and an
// existing file is truncated only after the open is known to be in place.
export function saveFile(
  dir: string,
  filename: string,
  data: Buffer,
  afterMkdir?: () => void,
  beforeOpen?: () => void,
): string {
  const name = basename(filename);
  if (!name || name === "." || name === "..") throw new Error(`Refusing to save a file named "${filename}"`);
  mkdirSync(validateSavePath(dir), { recursive: true });
  afterMkdir?.();
  const finalDir = validateSavePath(dir);
  const filePath = join(finalDir, name);
  if (isInsideProtectedDir(filePath)) {
    throw new Error(`Refusing to write ${filePath}: inside the mailaster config or log directory.`);
  }
  try {
    if (lstatSync(filePath).isSymbolicLink()) throw new Error(`Refusing to write through the symlink at ${filePath}.`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const previous = currentDirOrHome();
  process.chdir(finalDir);
  try {
    const fd = openInPinnedDir(finalDir, name, beforeOpen);
    try {
      ftruncateSync(fd, 0);
      writeSync(fd, data);
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  } finally {
    process.chdir(previous);
  }
  return filePath;
}

export function attachmentDestination(dir?: string): string {
  const root = process.env.MAILASTER_DOWNLOAD_DIR;
  if (root && !isAbsolute(root)) throw new Error("MAILASTER_DOWNLOAD_DIR must be an absolute path.");
  return validateSavePath(dir ?? (root || DEFAULT_DOWNLOAD_DIR), root ? [root] : ALLOWED_BASE_DIRS);
}

function stageAttachment(dir: string, filename: string, identity: string[]) {
  validateAttachmentPath(filename);
  const root = attachmentDestination(dir);
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const finalDir = join(root, "mail-" + key);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let createdDir = false;
  try {
    mkdirSync(finalDir, { mode: 0o700 });
    createdDir = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (attachmentDestination(finalDir) !== finalDir || lstatSync(finalDir).isSymbolicLink()) {
    throw new Error("Attachment directory changed or is a symlink.");
  }

  const stage = ".mailaster-" + randomUUID() + ".part";
  const directory = lstatSync(finalDir);
  function pinned<T>(run: () => T) {
    const previous = currentDirOrHome();
    process.chdir(finalDir);
    try {
      const here = statSync(".");
      if (here.dev !== directory.dev || here.ino !== directory.ino ||
          realpathSync.native(".") !== finalDir || realpathSync.native(finalDir) !== finalDir) {
        throw Error("Attachment directory moved while saving.");
      }
      return run();
    } finally { process.chdir(previous); }
  }

  // Never keep process.cwd() changed across a network await. Between the
  // synchronous open and publication steps we write only to the original fd.
  function removeEmptyDirectory() {
    if (complete || !createdDir) return;
    try {
      const current = lstatSync(finalDir);
      if (current.dev === directory.dev && current.ino === directory.ino) rmdirSync(finalDir);
    } catch { /* another writer or a published file is present */ }
  }
  let complete = false;
  let fd: number;
  try {
    fd = pinned(() => openSync(stage, "wx+", 0o600));
  } catch (error) {
    removeEmptyDirectory();
    throw error;
  }
  let size = 0;
  let published = false;
  const owned = (name: string) => {
    const file = lstatSync(name, { throwIfNoEntry: false });
    const staged = fstatSync(fd);
    return file?.dev === staged.dev && file.ino === staged.ino;
  };
  function write(data: Buffer) {
    if (size + data.length > MAX_DOWNLOAD_BYTES) throw Error("Attachment exceeds the 500 MiB limit.");
    for (let offset = 0; offset < data.length;) {
      const n = writeSync(fd, data, offset, data.length - offset);
      if (!n) throw Error("Incomplete attachment write.");
      offset += n;
    }
    size += data.length;
  }
  function finish() {
    fsyncSync(fd);
    return pinned(() => {
      if (!owned(stage) || fstatSync(fd).size !== size) throw Error("Attachment changed during download.");
      try {
        linkSync(stage, filename);
        published = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const path = join(finalDir, filename);
      const node = lstatSync(filename);
      if (node.isSymbolicLink()) throw Error("Attachment destination is a symlink.");
      if (!node.isFile() || node.size !== size) throw Error(`Another file already occupies ${path}.`);
      if (published) {
        if (!owned(filename)) throw Error("Attachment changed during publication.");
      } else {
        const existing = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(existing);
          if (stat.dev !== node.dev || stat.ino !== node.ino || !stat.isFile()) throw Error("Attachment changed while checking it.");
          const a = Buffer.allocUnsafe(Math.min(size, 65536)), b = Buffer.allocUnsafe(a.length);
          for (let pos = 0; pos < size;) {
            const n = readSync(existing, a, 0, Math.min(size - pos, a.length), pos);
            if (!n || readSync(fd, b, 0, n, pos) !== n || !a.subarray(0,n).equals(b.subarray(0,n)))
              throw Error(`Another file already occupies ${path}.`);
            pos += n;
          }
        } finally { closeSync(existing); }
      }
      const final = lstatSync(path);
      if (realpathSync.native(finalDir) !== finalDir || final.dev !== node.dev || final.ino !== node.ino || final.size !== size)
        throw Error("Saved attachment changed.");
      complete = true;
      return {status: published ? "downloaded" as const : "exists" as const, path, filename, size};
    });
  }
  function close() {
    try {
      pinned(() => {
        if (published && !complete && owned(filename)) unlinkSync(filename);
        if (owned(stage)) unlinkSync(stage);
      });
    } finally {
      closeSync(fd);
      removeEmptyDirectory();
    }
  }
  return {write,finish,close};
}

export function saveAttachment(dir: string, filename: string, data: Buffer, identity: string[]) {
  const stage = stageAttachment(dir, filename, identity);
  try {
    stage.write(data);
    return stage.finish();
  } finally { stage.close(); }
}

export async function saveAttachmentStream(dir: string, filename: string, chunks: AsyncIterable<Buffer> | Iterable<Buffer>,
    identity: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const stage = stageAttachment(dir, filename, identity);
  try {
    for await (const chunk of chunks) {
      signal?.throwIfAborted();
      stage.write(chunk);
    }
    signal?.throwIfAborted();
    return stage.finish();
  } finally { stage.close(); }
}
