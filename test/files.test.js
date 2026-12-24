import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkDownloadFolder, createJobFolder, insideFolder, listFiles, moveFile, pickAudio, readJson, removeJobFolder, writeJsonAtomic } from "../lib/files.js";

const JOB = "sf-0123456789abcdef0123456789abcdef";

async function tempRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-spotiflac-files-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("pickAudio keeps audio files with content and drops dotfiles, empty files and other types", () => {
  const listing = [
    { path: "01.flac", size: 10 },
    { path: ".01.flac.part", size: 10 },
    { path: "02.flac", size: 0 },
    { path: "cover.jpg", size: 10 },
    { path: "Disc 1/03.MP3", size: 5 },
  ];
  assert.deepEqual(
    pickAudio(listing, { single: false }).map((file) => file.path),
    ["01.flac", "Disc 1/03.MP3"],
  );
});

test("pickAudio skips the temporary stems Mornye leaves on audio files", () => {
  const listing = [
    { path: "a.tmp.m4a", size: 900 },
    { path: "b.download.flac", size: 900 },
    { path: "c.temp.mp3", size: 900 },
    { path: "d.part.flac", size: 900 },
    { path: "e.flac", size: 10 },
  ];
  assert.deepEqual(
    pickAudio(listing, { single: true }).map((file) => file.path),
    ["e.flac"],
  );
});

test("pickAudio with single keeps only the largest audio file", () => {
  const listing = [
    { path: "small.flac", size: 5 },
    { path: "big.flac", size: 50 },
  ];
  assert.deepEqual(pickAudio(listing, { single: true }), [{ path: "big.flac", size: 50 }]);
});

test("insideFolder rejects the folder itself, parents and escapes", () => {
  assert.equal(insideFolder("/a/b", "/a/b/c.flac"), true);
  assert.equal(insideFolder("/a/b", "/a/b"), false);
  assert.equal(insideFolder("/a/b", "/a/b/../c"), false);
  assert.equal(insideFolder("/a/b", "/a/bc/d"), false);
});

test("checkDownloadFolder needs an absolute path not overlapping the library", () => {
  assert.match(checkDownloadFolder("relative/dir", null), /absolute/);
  assert.equal(checkDownloadFolder("/media/dl/aurral-spotiflac", "/media/dl/aurral"), null);
  assert.match(checkDownloadFolder("/media/dl/aurral", "/media/dl/aurral"), /overlap/);
  assert.match(checkDownloadFolder("/media/dl/aurral/sub", "/media/dl/aurral"), /overlap/);
  assert.match(checkDownloadFolder("/media/dl", "/media/dl/aurral"), /overlap/);
});

test("writeJsonAtomic replaces the file and leaves no temp file behind", async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, "jobs", "state.json");
  await writeJsonAtomic(file, { a: 1 });
  await writeJsonAtomic(file, { a: 2 });
  assert.deepEqual(await readJson(file), { a: 2 });
  assert.deepEqual(await fs.readdir(path.join(root, "jobs")), ["state.json"]);
});

test("readJson returns null for a missing file and throws on corrupt JSON", async (t) => {
  const root = await tempRoot(t);
  assert.equal(await readJson(path.join(root, "missing.json")), null);
  await fs.writeFile(path.join(root, "bad.json"), "{");
  await assert.rejects(readJson(path.join(root, "bad.json")));
});

test("listFiles skips a file renamed while the folder is being listed", async (t) => {
  const root = await tempRoot(t);
  await fs.writeFile(path.join(root, "a.flac"), "a");
  await fs.writeFile(path.join(root, "b.flac.part"), "b");
  const lstat = fs.lstat;
  t.mock.method(fs, "lstat", async (file) => {
    if (file.endsWith(".part")) await fs.rename(file, file.slice(0, -".part".length));
    return lstat(file);
  });
  assert.deepEqual((await listFiles(root)).map((file) => file.path), ["a.flac"]);
});

test("listFiles skips symlinks and dotfiles instead of following them out of the folder", async (t) => {
  const root = await tempRoot(t);
  const job = path.join(root, JOB);
  const outside = path.join(root, "outside");
  await fs.mkdir(job);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.flac"), "outside");
  await fs.writeFile(path.join(job, "real.flac"), "audio");
  await fs.writeFile(path.join(job, ".hidden.flac"), "audio");
  await fs.symlink(path.join(outside, "secret.flac"), path.join(job, "link.flac"));
  await fs.symlink(outside, path.join(job, "linked-dir"));
  assert.deepEqual(
    (await listFiles(job)).map((file) => file.path),
    ["real.flac"],
  );
});

test("createJobFolder does not create a missing download folder", async (t) => {
  const root = await tempRoot(t);
  await assert.rejects(createJobFolder(path.join(root, "not-mounted", `sf-${"a".repeat(32)}`)));
  await assert.rejects(fs.access(path.join(root, "not-mounted")));
});

test("moveFile moves a file to its destination", async (t) => {
  const root = await tempRoot(t);
  await fs.writeFile(path.join(root, "a.flac"), "audio");
  await moveFile(path.join(root, "a.flac"), path.join(root, "b.flac"));
  assert.equal(await fs.readFile(path.join(root, "b.flac"), "utf8"), "audio");
  await assert.rejects(fs.access(path.join(root, "a.flac")));
});

test("moveFile copies and then removes the source when rename crosses filesystems", async (t) => {
  const root = await tempRoot(t);
  await fs.writeFile(path.join(root, "a.flac"), "audio");
  const crossDevice = async () => {
    throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
  };
  await moveFile(path.join(root, "a.flac"), path.join(root, "b.flac"), { rename: crossDevice });
  assert.equal(await fs.readFile(path.join(root, "b.flac"), "utf8"), "audio");
  await assert.rejects(fs.access(path.join(root, "a.flac")));
  assert.deepEqual(await fs.readdir(root), ["b.flac"]);
});

test("removeJobFolder deletes only sf-<hex> folders directly under the download folder", async (t) => {
  const root = await tempRoot(t);
  const downloads = path.join(root, "downloads");
  const job = path.join(downloads, JOB);
  await fs.mkdir(job, { recursive: true });
  await fs.writeFile(path.join(job, "a.flac"), "audio");
  await removeJobFolder(downloads, job);
  await assert.rejects(fs.access(job));

  const other = path.join(downloads, "keep-me");
  await fs.mkdir(other);
  await removeJobFolder(downloads, other);
  await removeJobFolder(downloads, path.join(downloads, "..", JOB));
  await fs.access(other);
});

test("removeJobFolder unlinks a symlinked job folder without touching its target", async (t) => {
  const root = await tempRoot(t);
  const downloads = path.join(root, "downloads");
  const outside = path.join(root, "outside");
  await fs.mkdir(downloads);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "keep.flac"), "audio");
  const link = path.join(downloads, JOB);
  await fs.symlink(outside, link);
  await removeJobFolder(downloads, link);
  assert.equal(await fs.readFile(path.join(outside, "keep.flac"), "utf8"), "audio");
});
