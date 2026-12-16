import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { writePortableArchive } from "../scripts/portable-archive.mjs";
import {
  extractPortableTarGz,
  installPortableUpdate,
  latestPortableRelease,
  parseSha256Sums,
} from "../server/portable-update.mjs";

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function releasePayload(version, { archiveSha = null, sumsSha = null, includeAssets = true, draft = false, prerelease = false } = {}) {
  const archiveName = `reach-${version}-portable.tar.gz`;
  return {
    tag_name: `v${version}`,
    draft,
    prerelease,
    published_at: "2026-12-15T18:00:00Z",
    assets: includeAssets
      ? [
          {
            name: archiveName,
            browser_download_url: `https://github.com/nalebc/reach/releases/download/v${version}/${archiveName}`,
            ...(archiveSha ? { digest: `sha256:${archiveSha}` } : {}),
          },
          {
            name: "SHA256SUMS",
            browser_download_url: `https://github.com/nalebc/reach/releases/download/v${version}/SHA256SUMS`,
            ...(sumsSha ? { digest: `sha256:${sumsSha}` } : {}),
          },
        ]
      : [],
  };
}

function makeTarBuffer(entries) {
  const blocks = [];
  for (const entry of entries) {
    const data = entry.data ? Buffer.from(entry.data) : Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    header.write((entry.mode ?? 0o644).toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(entry.type ?? "0", 156, 1, "ascii");
    if (entry.linkname) header.write(entry.linkname, 157, 100, "utf8");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function buildFixtureArchive(dir, version) {
  const stage = path.join(dir, `stage-${version}`);
  fs.mkdirSync(path.join(stage, "src", "nested", "very-long-directory-segment-to-exercise-pax-extended-headers-in-tar"), { recursive: true });
  fs.mkdirSync(path.join(stage, "dist"), { recursive: true });
  fs.mkdirSync(path.join(stage, "bin"), { recursive: true });
  fs.mkdirSync(path.join(stage, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(stage, "server"), { recursive: true });
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ name: "@nalebc/reach", version }));
  fs.writeFileSync(path.join(stage, "src", "main.tsx"), `export const version = "${version}";\n`);
  fs.writeFileSync(
    path.join(stage, "src", "nested", "very-long-directory-segment-to-exercise-pax-extended-headers-in-tar", "long-entry-name-that-exceeds-one-hundred-bytes-total.txt"),
    `long-${version}`,
  );
  fs.writeFileSync(path.join(stage, "dist", "index.html"), `<!doctype html><title>Reach ${version}</title>`);
  fs.writeFileSync(path.join(stage, "bin", "reach.mjs"), `// bin ${version}\n`);
  fs.writeFileSync(path.join(stage, "scripts", "bootstrap.mjs"), `// bootstrap ${version}\n`);
  fs.writeFileSync(path.join(stage, "server", "index.mjs"), `// server ${version}\n`);
  fs.writeFileSync(path.join(stage, "reach"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  const archive = path.join(dir, `reach-${version}-portable.tar.gz`);
  await writePortableArchive(stage, archive);
  const bytes = fs.readFileSync(archive);
  return { archive, bytes, sha: sha256(bytes) };
}

test("latestPortableRelease checks published GitHub releases and requires portable assets", async () => {
  const answer = (status, body) => async (url) => {
    assert.equal(url, "https://api.github.com/repos/nalebc/reach/releases/latest");
    return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) };
  };
  const found = await latestPortableRelease({ fetch: answer(200, releasePayload("0.6.3")) });
  assert.equal(found.state, "found");
  assert.equal(found.version, "0.6.3");
  assert.equal(found.archiveName, "reach-0.6.3-portable.tar.gz");
  assert.deepEqual(await latestPortableRelease({ fetch: answer(200, releasePayload("0.6.3", { includeAssets: false })) }), { state: "offline" });
  assert.deepEqual(await latestPortableRelease({ fetch: answer(200, releasePayload("0.6.3", { draft: true })) }), { state: "offline" });
  assert.deepEqual(await latestPortableRelease({ fetch: answer(200, releasePayload("0.6.3", { prerelease: true })) }), { state: "offline" });
  assert.deepEqual(await latestPortableRelease({ fetch: answer(404, {}) }), { state: "unpublished" });
  assert.deepEqual(await latestPortableRelease({ fetch: async () => { throw Error("offline"); } }), { state: "offline" });
});

test("parseSha256Sums selects the exact portable archive hash and rejects conflicts", () => {
  const a = "a".repeat(64), b = "b".repeat(64);
  assert.equal(parseSha256Sums(`${a}  nalebc-reach-0.6.3.tgz\n${b}  reach-0.6.3-portable.tar.gz\n`, "reach-0.6.3-portable.tar.gz"), b);
  assert.throws(() => parseSha256Sums(`${a}  nalebc-reach-0.6.3.tgz\n`, "reach-0.6.3-portable.tar.gz"), /doesn't list/);
  assert.throws(() => parseSha256Sums(`${a}  reach-0.6.3-portable.tar.gz\n${b}  reach-0.6.3-portable.tar.gz\n`, "reach-0.6.3-portable.tar.gz"), /Conflicting/);
});

test("installPortableUpdate verifies SHA-256, follows allowed GitHub redirects, replaces program files, and preserves state", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reach-portable-upd-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "installed");
  fs.mkdirSync(path.join(root, ".reach"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@nalebc/reach", version: "0.1.0" }));
  fs.writeFileSync(path.join(root, "src", "main.tsx"), "old");
  fs.writeFileSync(path.join(root, "dist", "stale-old-chunk.js"), "stale");
  fs.writeFileSync(path.join(root, ".reach", "settings.json"), '{"owner":"sam"}');
  fs.writeFileSync(path.join(root, "node_modules", "keep.txt"), "deps");

  const next = await buildFixtureArchive(tmp, "0.2.0");
  const sumsText = `${next.sha}  reach-0.2.0-portable.tar.gz\n`;
  const sumsSha = sha256(Buffer.from(sumsText));
  const payload = releasePayload("0.2.0", { archiveSha: next.sha, sumsSha });
  const redirectedUrl = "https://objects.githubusercontent.com/github-production-release-asset/reach-0.2.0-portable.tar.gz";

  const mockFetch = async (url) => {
    if (url === "https://api.github.com/repos/nalebc/reach/releases/tags/v0.2.0") {
      return { status: 200, ok: true, text: async () => JSON.stringify(payload) };
    }
    if (url === "https://github.com/nalebc/reach/releases/download/v0.2.0/SHA256SUMS") {
      return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(sumsText) };
    }
    if (url === "https://github.com/nalebc/reach/releases/download/v0.2.0/reach-0.2.0-portable.tar.gz") {
      return { status: 302, ok: false, headers: new Headers({ location: redirectedUrl }) };
    }
    if (url === redirectedUrl) {
      return { status: 200, ok: true, arrayBuffer: async () => next.bytes };
    }
    throw Error(`unexpected URL ${url}`);
  };

  const logs = [];
  const result = await installPortableUpdate(
    { source: false, portable: true, version: "0.1.0", name: "@nalebc/reach", root },
    "0.2.0",
    { fetch: mockFetch, log: (line) => logs.push(line) },
  );
  assert.deepEqual(result, { version: "0.2.0", sha256: next.sha });
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version, "0.2.0");
  assert.equal(fs.readFileSync(path.join(root, "dist", "index.html"), "utf8"), "<!doctype html><title>Reach 0.2.0</title>");
  assert.equal(fs.existsSync(path.join(root, "dist", "stale-old-chunk.js")), false, "stale files inside replaced folders are removed");
  assert.equal(
    fs.readFileSync(
      path.join(root, "src", "nested", "very-long-directory-segment-to-exercise-pax-extended-headers-in-tar", "long-entry-name-that-exceeds-one-hundred-bytes-total.txt"),
      "utf8",
    ),
    "long-0.2.0",
    "PAX long paths extract cleanly",
  );
  if (process.platform !== "win32") {
    assert.ok(fs.statSync(path.join(root, "reach")).mode & 0o111, "portable launcher keeps executable mode");
  }
  assert.equal(fs.readFileSync(path.join(root, ".reach", "settings.json"), "utf8"), '{"owner":"sam"}', ".reach state is preserved");
  assert.equal(fs.readFileSync(path.join(root, "node_modules", "keep.txt"), "utf8"), "deps", "node_modules is preserved");
  assert.equal(fs.readdirSync(root).some((name) => name.startsWith(".reach-update-")), false, "staging folder cleaned up");
  assert.ok(logs.some((line) => /Verified SHA-256/.test(line)));
});

test("installPortableUpdate fails closed on bad checksum, untrusted redirect, and rolls back on mid-swap rename error", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reach-portable-fail-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "installed");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@nalebc/reach", version: "0.1.0" }));
  fs.writeFileSync(path.join(root, "src", "main.tsx"), "keep-0.1.0");
  fs.writeFileSync(path.join(root, "dist", "index.html"), "old-html");

  const next = await buildFixtureArchive(tmp, "0.2.0");
  const sumsText = `${next.sha}  reach-0.2.0-portable.tar.gz\n`;
  const payload = releasePayload("0.2.0", { archiveSha: next.sha });
  const install = { source: false, portable: true, version: "0.1.0", name: "@nalebc/reach", root };

  // 1. Untrusted redirect host is refused.
  await assert.rejects(
    installPortableUpdate(install, "0.2.0", {
      fetch: async (url) => {
        if (url.includes("/releases/tags/")) return { status: 200, ok: true, text: async () => JSON.stringify(payload) };
        if (url.endsWith("SHA256SUMS")) return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(sumsText) };
        return { status: 302, ok: false, headers: new Headers({ location: "https://evil.example/reach.tar.gz" }) };
      },
    }),
    /unexpected host/,
  );

  // 2. Corrupted archive bytes fail SHA-256 verification before extraction.
  await assert.rejects(
    installPortableUpdate(install, "0.2.0", {
      fetch: async (url) => {
        if (url.includes("/releases/tags/")) return { status: 200, ok: true, text: async () => JSON.stringify(payload) };
        if (url.endsWith("SHA256SUMS")) return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(sumsText) };
        return { status: 200, ok: true, arrayBuffer: async () => Buffer.from("tampered-bytes") };
      },
    }),
    /SHA-256 verification/,
  );

  // 3. Failure while swapping package.json rolls back earlier entries cleanly.
  await assert.rejects(
    installPortableUpdate(install, "0.2.0", {
      fetch: async (url) => {
        if (url.includes("/releases/tags/")) return { status: 200, ok: true, text: async () => JSON.stringify(payload) };
        if (url.endsWith("SHA256SUMS")) return { status: 200, ok: true, arrayBuffer: async () => Buffer.from(sumsText) };
        return { status: 200, ok: true, arrayBuffer: async () => next.bytes };
      },
      renameSync: (from, to) => {
        if (path.basename(to) === "package.json" && to.startsWith(root + path.sep) && !to.includes(".reach-update-")) {
          throw Object.assign(Error("simulated rename failure"), { code: "EIO" });
        }
        return fs.renameSync(from, to);
      },
    }),
    /simulated rename failure/,
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version, "0.1.0");
  assert.equal(fs.readFileSync(path.join(root, "src", "main.tsx"), "utf8"), "keep-0.1.0", "rolled back src");
  assert.equal(fs.readFileSync(path.join(root, "dist", "index.html"), "utf8"), "old-html", "rolled back dist");
  assert.equal(fs.readdirSync(root).some((name) => name.startsWith(".reach-update-")), false, "staging cleaned up after rollback");
});

test("extractPortableTarGz rejects symlinks, path traversal, and reserved .reach entries", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reach-portable-tar-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cases = [
    { label: "symlink", entries: [{ name: "reach/link", type: "2", linkname: "/etc/passwd" }], pattern: /unsupported entry type/ },
    { label: "traversal", entries: [{ name: "reach/../escape.txt", type: "0", data: "nope" }], pattern: /unsafe path/ },
    { label: "outside reach", entries: [{ name: "other/file.txt", type: "0", data: "nope" }], pattern: /outside reach/ },
    { label: "reserved .reach", entries: [{ name: "reach/.reach/state.json", type: "0", data: "{}" }], pattern: /reserved path/ },
  ];
  for (const item of cases) {
    const archive = path.join(tmp, `${item.label.replace(/\s+/g, "-")}.tar.gz`);
    fs.writeFileSync(archive, makeTarBuffer(item.entries));
    await assert.rejects(extractPortableTarGz(archive, path.join(tmp, `out-${item.label}`)), item.pattern, item.label);
  }
});
