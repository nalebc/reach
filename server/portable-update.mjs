// Direct, verified self-update for portable archive installs of Reach.
// Downloads the exact confirmed release's portable archive and SHA256SUMS from
// GitHub Releases, checks the SHA-256 digest before extracting, extracts with a
// pure-Node POSIX tar/gzip reader (no external tar or npm dependencies needed),
// and swaps program files into place with rollback while preserving .reach/
// state and node_modules/.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { parseVersion } from "./versions.mjs";
import { boundedResponseText } from "./http-response.mjs";

export const PACKAGE = "@nalebc/reach";
export const REPOSITORY = "nalebc/reach";
export const RELEASES_PAGE = `https://github.com/${REPOSITORY}/releases`;
export const PORTABLE_MANUAL = `Download the new portable archive from ${RELEASES_PAGE} and follow docs/RELEASE.md to replace this copy.`;

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);
const MAX_REDIRECTS = 5;
const MAX_RELEASE_JSON_BYTES = 256 * 1024;
const MAX_SUMS_BYTES = 64 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 20_000;
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024;
const RESERVED_TOP_LEVEL = new Set([".reach", "node_modules", ".git"]);
const REQUIRED_FILES = ["package.json", "src/main.tsx", "dist/index.html", "bin/reach.mjs", "scripts/bootstrap.mjs"];
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function parseAllowedHttpsUrl(raw, allowedHosts = ALLOWED_DOWNLOAD_HOSTS) {
  let parsed;
  try {
    parsed = new URL(String(raw));
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || !allowedHosts.has(parsed.hostname)) return null;
  return parsed.href;
}

function parseDigest(value) {
  if (typeof value !== "string") return null;
  const match = /^sha256:([a-f0-9]{64})$/i.exec(value.trim());
  return match ? match[1].toLowerCase() : null;
}

export function parsePortableRelease(release, expectedVersion = null) {
  const version = parseVersion(release?.tag_name)?.text;
  if (
    !version ||
    (expectedVersion && version !== expectedVersion) ||
    release.tag_name !== `v${version}` ||
    release.draft !== false ||
    release.prerelease !== false ||
    typeof release.published_at !== "string" ||
    !Number.isFinite(Date.parse(release.published_at)) ||
    !Array.isArray(release.assets)
  ) {
    return null;
  }
  const archiveName = `reach-${version}-portable.tar.gz`;
  const expectedArchiveUrl = `https://github.com/${REPOSITORY}/releases/download/v${version}/${archiveName}`;
  const expectedSumsUrl = `https://github.com/${REPOSITORY}/releases/download/v${version}/SHA256SUMS`;
  const archiveAsset = release.assets.find((asset) => asset?.name === archiveName);
  const sumsAsset = release.assets.find((asset) => asset?.name === "SHA256SUMS");
  if (
    archiveAsset?.browser_download_url !== expectedArchiveUrl ||
    sumsAsset?.browser_download_url !== expectedSumsUrl
  ) {
    return null;
  }
  return {
    state: "found",
    version,
    tag: release.tag_name,
    archiveName,
    archiveUrl: expectedArchiveUrl,
    archiveDigest: parseDigest(archiveAsset.digest),
    sumsUrl: expectedSumsUrl,
    sumsDigest: parseDigest(sumsAsset.digest),
  };
}

function combineSignals(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

export async function latestPortableRelease({
  fetch: get = globalThis.fetch,
  timeoutMs = 8000,
  maxBytes = MAX_RELEASE_JSON_BYTES,
  signal,
} = {}) {
  try {
    const res = await get(`https://api.github.com/repos/${REPOSITORY}/releases/latest`, {
      signal: combineSignals(timeoutMs, signal),
      redirect: "error",
      headers: { accept: "application/vnd.github+json", "user-agent": "Reach-updater" },
    });
    if (res.status === 404) return { state: "unpublished" };
    if (!res.ok) return { state: "offline" };
    const release = JSON.parse(await boundedResponseText(res, maxBytes));
    return parsePortableRelease(release) || { state: "offline" };
  } catch {
    return { state: "offline" };
  }
}

export async function portableReleaseForVersion(
  version,
  { fetch: get = globalThis.fetch, timeoutMs = 15_000, maxBytes = MAX_RELEASE_JSON_BYTES, signal } = {},
) {
  const wanted = parseVersion(version)?.text;
  if (!wanted) throw Error("Invalid Reach version.");
  const res = await get(`https://api.github.com/repos/${REPOSITORY}/releases/tags/v${wanted}`, {
    signal: combineSignals(timeoutMs, signal),
    redirect: "error",
    headers: { accept: "application/vnd.github+json", "user-agent": "Reach-updater" },
  });
  if (res.status === 404) throw Error(`Reach ${wanted} release wasn't found on GitHub.`);
  if (!res.ok) throw Error(`GitHub returned ${res.status} while looking up Reach ${wanted}.`);
  const parsed = parsePortableRelease(JSON.parse(await boundedResponseText(res, maxBytes)), wanted);
  if (!parsed) throw Error(`Reach ${wanted} doesn't have a verified portable archive and SHA256SUMS.`);
  return parsed;
}

export function parseSha256Sums(text, filename) {
  let found = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-f0-9]{64})  (.+)$/i.exec(line);
    if (!match) continue;
    if (match[2] !== filename) continue;
    const hash = match[1].toLowerCase();
    if (found && found !== hash) throw Error(`Conflicting SHA-256 entries for ${filename}.`);
    found = hash;
  }
  if (!found) throw Error(`SHA256SUMS doesn't list ${filename}.`);
  return found;
}

async function fetchAllowedAsset(
  url,
  { fetch: get = globalThis.fetch, timeoutMs = 60_000, signal, allowedHosts = ALLOWED_DOWNLOAD_HOSTS } = {},
) {
  let current = parseAllowedHttpsUrl(url, allowedHosts);
  if (!current) throw Error("Refusing to download from an unexpected URL.");
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await get(current, {
      signal: combineSignals(timeoutMs, signal),
      redirect: "manual",
      headers: { "user-agent": "Reach-updater" },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers?.get?.("location");
      if (!location || hop === MAX_REDIRECTS) throw Error("Too many or invalid redirects while downloading release.");
      const next = parseAllowedHttpsUrl(new URL(location, current).href, allowedHosts);
      if (!next) throw Error("Refusing redirect to an unexpected host.");
      current = next;
      continue;
    }
    if (!res.ok) throw Error(`Release download failed with HTTP ${res.status}.`);
    return res;
  }
  throw Error("Too many redirects while downloading release.");
}

async function readResponseToBuffer(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw Error("Downloaded release file exceeded its size limit.");
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += chunk.length;
      if (total > maxBytes) throw Error("Downloaded release file exceeded its size limit.");
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

async function downloadVerifiedFile(
  url,
  destPath,
  expectedSha256,
  { fetch: get = globalThis.fetch, timeoutMs = 300_000, maxBytes = MAX_ARCHIVE_BYTES, signal } = {},
) {
  const res = await fetchAllowedAsset(url, { fetch: get, timeoutMs, signal });
  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(destPath, { flags: "wx", mode: 0o600 });
  const writeChunk = (chunk) =>
    new Promise((resolve, reject) => {
      if (out.write(chunk)) return resolve();
      out.once("drain", resolve);
      out.once("error", reject);
    });
  let total = 0;
  try {
    if (!res.body || typeof res.body.getReader !== "function") {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw Error("Portable archive exceeded its size limit.");
      hash.update(buf);
      await writeChunk(buf);
    } else {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          total += chunk.length;
          if (total > maxBytes) throw Error("Portable archive exceeded its size limit.");
          hash.update(chunk);
          await writeChunk(chunk);
        }
      } finally {
        reader.releaseLock?.();
      }
    }
    await new Promise((resolve, reject) => {
      out.once("error", reject);
      out.end(resolve);
    });
  } catch (error) {
    out.destroy();
    fs.rmSync(destPath, { force: true });
    throw error;
  }
  const actual = hash.digest("hex");
  if (actual !== expectedSha256) {
    fs.rmSync(destPath, { force: true });
    throw Error("Downloaded portable archive failed SHA-256 verification.");
  }
  return actual;
}

function readTarString(block, start, length) {
  let end = start;
  const max = start + length;
  while (end < max && block[end] !== 0) end++;
  return block.subarray(start, end).toString("utf8");
}

function readTarNumber(block, start, length) {
  if (block[start] & 0x80) {
    let value = BigInt(block[start] & 0x7f);
    for (let i = start + 1; i < start + length; i++) value = (value << 8n) | BigInt(block[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("Portable archive entry is too large.");
    return Number(value);
  }
  const raw = readTarString(block, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw Error("Portable archive header has an invalid number.");
  return Number.parseInt(raw, 8);
}

function verifyTarChecksum(block) {
  const expected = readTarNumber(block, 148, 8);
  let unsigned = 0;
  for (let i = 0; i < 512; i++) unsigned += i >= 148 && i < 156 ? 32 : block[i];
  if (unsigned !== expected) throw Error("Portable archive header checksum failed.");
}

function parsePaxRecords(buf) {
  const records = {};
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space < 0) break;
    const len = Number.parseInt(buf.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || offset + len > buf.length) break;
    const line = buf.subarray(space + 1, offset + len - 1).toString("utf8");
    const eq = line.indexOf("=");
    if (eq > 0) records[line.slice(0, eq)] = line.slice(eq + 1);
    offset += len;
  }
  return records;
}

function validatePortableEntryPath(rawName, isDirectory) {
  if (typeof rawName !== "string" || !rawName || rawName.includes("\0") || rawName.includes("\\") || rawName.startsWith("/")) {
    throw Error("Portable archive contains an invalid path.");
  }
  const trimmed = rawName.replace(/\/+$/, "");
  if (trimmed === "reach") {
    if (!isDirectory) throw Error("Portable archive root entry must be a directory.");
    return [];
  }
  if (!trimmed.startsWith("reach/")) throw Error(`Unexpected entry outside reach/ in portable archive: ${rawName}`);
  const rel = trimmed.slice("reach/".length);
  const parts = rel.split("/");
  if (!parts.length || parts.some((segment) => !segment || segment === "." || segment === ".." || /^[A-Za-z]:/.test(segment))) {
    throw Error(`Portable archive contains an unsafe path: ${rawName}`);
  }
  if (RESERVED_TOP_LEVEL.has(parts[0]) || parts[0].startsWith(".reach-update-")) {
    throw Error(`Portable archive attempted to overwrite a reserved path: ${parts[0]}`);
  }
  return parts;
}

export async function extractPortableTarGz(
  archivePath,
  destDir,
  { maxFiles = MAX_EXTRACTED_FILES, maxBytes = MAX_EXTRACTED_BYTES, platform = process.platform } = {},
) {
  const destRoot = path.resolve(destDir);
  fs.mkdirSync(destRoot, { recursive: true, mode: 0o755 });
  const gunzip = zlib.createGunzip();
  const input = fs.createReadStream(archivePath);
  const stream = input.pipe(gunzip);
  input.once("error", (error) => gunzip.destroy(error));

  let state = "header";
  let pending = Buffer.alloc(0);
  let zeroBlocks = 0;
  let paxGlobal = {};
  let paxNext = null;
  let gnuLongName = null;
  let current = null;
  let remaining = 0;
  let skipPadding = 0;
  let fileCount = 0;
  let totalBytes = 0;

  const consume = async () => {
    while (true) {
      if (state === "skip") {
        if (pending.length === 0) return;
        const take = Math.min(skipPadding, pending.length);
        pending = pending.subarray(take);
        skipPadding -= take;
        if (skipPadding === 0) state = "header";
        continue;
      }
      if (state === "meta") {
        if (pending.length < remaining) return;
        const data = pending.subarray(0, remaining);
        pending = pending.subarray(remaining);
        if (current.type === "x") paxNext = parsePaxRecords(data);
        else if (current.type === "g") paxGlobal = { ...paxGlobal, ...parsePaxRecords(data) };
        else if (current.type === "L") gnuLongName = data.toString("utf8").replace(/\0+$/, "");
        skipPadding = current.padding;
        current = null;
        remaining = 0;
        state = skipPadding > 0 ? "skip" : "header";
        continue;
      }
      if (state === "file") {
        if (remaining > 0) {
          if (pending.length === 0) return;
          const take = Math.min(remaining, pending.length);
          const chunk = pending.subarray(0, take);
          pending = pending.subarray(take);
          remaining -= take;
          fs.writeSync(current.fd, chunk);
        }
        if (remaining === 0) {
          fs.closeSync(current.fd);
          if (platform !== "win32") fs.chmodSync(current.target, current.mode);
          skipPadding = current.padding;
          current = null;
          state = skipPadding > 0 ? "skip" : "header";
        }
        continue;
      }
      // Header state: need 512 bytes.
      if (pending.length < 512) return;
      const block = pending.subarray(0, 512);
      pending = pending.subarray(512);
      if (block.every((byte) => byte === 0)) {
        zeroBlocks++;
        if (zeroBlocks >= 2) {
          state = "done";
          return;
        }
        continue;
      }
      zeroBlocks = 0;
      verifyTarChecksum(block);
      const typeByte = block[156];
      const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
      let size = readTarNumber(block, 124, 12);
      const mode = readTarNumber(block, 100, 8);
      if (type === "x" || type === "g" || type === "L") {
        if (size > 1024 * 1024) throw Error("Portable archive metadata header is too large.");
        const padding = (512 - (size % 512)) % 512;
        current = { type, padding };
        remaining = size;
        state = "meta";
        continue;
      }
      const pax = paxNext ? { ...paxGlobal, ...paxNext } : paxGlobal;
      paxNext = null;
      const prefix = readTarString(block, 345, 155);
      const baseName = readTarString(block, 0, 100);
      const rawName = pax.path || gnuLongName || (prefix ? `${prefix}/${baseName}` : baseName);
      gnuLongName = null;
      if (pax.size !== undefined) {
        const parsedSize = Number(pax.size);
        if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) throw Error("Invalid PAX size in portable archive.");
        size = parsedSize;
      }
      if (type !== "0" && type !== "5") {
        throw Error(`Portable archive contains an unsupported entry type (${type}).`);
      }
      const parts = validatePortableEntryPath(rawName, type === "5");
      fileCount++;
      if (fileCount > maxFiles) throw Error("Portable archive contains too many entries.");
      const padding = (512 - (size % 512)) % 512;
      if (type === "5") {
        if (parts.length > 0) {
          const target = path.resolve(destRoot, ...parts);
          if (!target.startsWith(destRoot + path.sep)) throw Error("Portable archive directory escaped destination.");
          fs.mkdirSync(target, { recursive: true, mode: 0o755 });
        }
        skipPadding = size + padding;
        state = skipPadding > 0 ? "skip" : "header";
        continue;
      }
      totalBytes += size;
      if (totalBytes > maxBytes) throw Error("Portable archive exceeded the extracted size limit.");
      const target = path.resolve(destRoot, ...parts);
      if (!target.startsWith(destRoot + path.sep)) throw Error("Portable archive file escaped destination.");
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
      const fileMode = mode & 0o111 ? 0o755 : 0o644;
      const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, fileMode);
      current = { fd, target, mode: fileMode, padding };
      remaining = size;
      state = "file";
    }
  };

  try {
    for await (const chunk of stream) {
      if (state === "done") continue;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      await consume();
    }
    if (state !== "done" && (state !== "header" || pending.length > 0 || current)) {
      throw Error("Portable archive ended unexpectedly.");
    }
  } finally {
    if (current?.fd !== undefined) {
      try { fs.closeSync(current.fd); } catch { /* ignore */ }
    }
  }
}

async function renameWithRetry(from, to, { platform = process.platform, renameSync = fs.renameSync } = {}) {
  const attempts = platform === "win32" ? 8 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (attempt === attempts - 1 || !RETRYABLE_RENAME_CODES.has(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)));
    }
  }
}

export async function applyPortableStage(
  root,
  stageDir,
  targetVersion,
  { platform = process.platform, renameSync = fs.renameSync } = {},
) {
  const wanted = parseVersion(targetVersion)?.text;
  if (!wanted) throw Error("Invalid target version.");
  const extracted = path.join(stageDir, "extracted");
  for (const rel of REQUIRED_FILES) {
    if (!fs.existsSync(path.join(extracted, ...rel.split("/")))) {
      throw Error(`Extracted portable archive is missing ${rel}.`);
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(extracted, "package.json"), "utf8"));
  if (pkg.name !== PACKAGE || parseVersion(pkg.version)?.text !== wanted) {
    throw Error(`Extracted portable archive reports ${pkg.name || "unknown"}@${pkg.version || "unknown"}, expected ${PACKAGE}@${wanted}.`);
  }
  const entries = fs.readdirSync(extracted).filter((name) => {
    if (RESERVED_TOP_LEVEL.has(name) || name.startsWith(".reach-update-")) {
      throw Error(`Refusing to replace reserved entry ${name}.`);
    }
    return true;
  });
  // Swap package.json last so the reported version changes only after every
  // other file and directory is in place.
  entries.sort((a, b) => (a === "package.json" ? 1 : b === "package.json" ? -1 : a.localeCompare(b)));
  const backupDir = path.join(stageDir, "backup");
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const swapped = [];
  try {
    for (const name of entries) {
      const src = path.join(extracted, name);
      const dest = path.join(root, name);
      const backup = path.join(backupDir, name);
      const hadOld = fs.existsSync(dest);
      if (hadOld) await renameWithRetry(dest, backup, { platform, renameSync });
      try {
        await renameWithRetry(src, dest, { platform, renameSync });
      } catch (error) {
        if (hadOld && fs.existsSync(backup) && !fs.existsSync(dest)) {
          try { await renameWithRetry(backup, dest, { platform }); } catch { /* best effort */ }
        }
        throw error;
      }
      swapped.push({ name, hadOld });
    }
  } catch (error) {
    for (let i = swapped.length - 1; i >= 0; i--) {
      const { name, hadOld } = swapped[i];
      const dest = path.join(root, name);
      const backup = path.join(backupDir, name);
      try {
        fs.rmSync(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        if (hadOld && fs.existsSync(backup)) await renameWithRetry(backup, dest, { platform });
      } catch { /* best-effort rollback */ }
    }
    throw error;
  }
}

export async function installPortableUpdate(
  install,
  version,
  {
    fetch: get = globalThis.fetch,
    log = () => {},
    signal,
    timeoutMs = 300_000,
    maxArchiveBytes = MAX_ARCHIVE_BYTES,
    platform = process.platform,
    renameSync = fs.renameSync,
  } = {},
) {
  const wanted = parseVersion(version)?.text;
  if (!wanted || !install?.portable || !install?.root || install?.reason) {
    throw Error("This installation can't be updated as a portable copy.");
  }
  log(`Looking up Reach ${wanted} on GitHub Releases…`);
  const release = await portableReleaseForVersion(wanted, { fetch: get, timeoutMs: Math.min(timeoutMs, 15_000), signal });
  log(`Downloading SHA256SUMS for Reach ${wanted}…`);
  const sumsRes = await fetchAllowedAsset(release.sumsUrl, { fetch: get, timeoutMs: Math.min(timeoutMs, 30_000), signal });
  const sumsBuf = await readResponseToBuffer(sumsRes, MAX_SUMS_BYTES);
  if (release.sumsDigest) {
    const actualSums = crypto.createHash("sha256").update(sumsBuf).digest("hex");
    if (actualSums !== release.sumsDigest) throw Error("SHA256SUMS failed digest verification.");
  }
  const expectedSha256 = parseSha256Sums(sumsBuf.toString("utf8"), release.archiveName);
  if (release.archiveDigest && release.archiveDigest !== expectedSha256) {
    throw Error("Release checksum mismatch between GitHub metadata and SHA256SUMS.");
  }
  const stageDir = path.join(install.root, `.reach-update-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const archivePath = path.join(stageDir, release.archiveName);
  try {
    log(`Downloading ${release.archiveName}…`);
    await downloadVerifiedFile(release.archiveUrl, archivePath, expectedSha256, {
      fetch: get,
      timeoutMs,
      maxBytes: maxArchiveBytes,
      signal,
    });
    log(`Verified SHA-256 (${expectedSha256.slice(0, 12)}…). Extracting…`);
    await extractPortableTarGz(archivePath, path.join(stageDir, "extracted"), { platform });
    log(`Replacing Reach files in ${install.root}…`);
    await applyPortableStage(install.root, stageDir, wanted, { platform, renameSync });
    log(`Reach ${wanted} files are in place.`);
    return { version: wanted, sha256: expectedSha256 };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
