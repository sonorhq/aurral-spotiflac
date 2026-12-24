import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fakeWorld } from "../fixtures/fake-mornye.js";
import { readJson } from "../lib/files.js";

const TRACK_ID = "4uLU6hMCjMI75M1A2tKUQC";
const OTHER_TRACK_ID = "7ouMYWpwJ422jRcDASZB7P";
const ALBUM_ID = "2noRn2Aes5aoNVsU6iWThc";
// Real time, because the sweep compares real file mtimes with the mocked clock.
const START = Date.now();
const HOUR = 60 * 60_000;
const HEX = "0123456789abcdef0123456789abcdef";

async function setup(t, { settings = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-spotiflac-plugin-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dirs = {
    library: path.join(root, "library"),
    downloads: path.join(root, "downloads"),
    data: path.join(root, "data"),
    staging: path.join(root, "staging", "pending-1"),
  };
  await fs.mkdir(dirs.library, { recursive: true });
  await fs.mkdir(dirs.downloads, { recursive: true });
  const world = fakeWorld(t);
  const module = await import("../index.js");
  const plugin = module.default;
  const base = {
    settings: {
      url: "http://mornye.test",
      token: "",
      downloadFolder: dirs.downloads,
      quality: "LOSSLESS",
      services: "",
      timeoutSeconds: 600,
      maxConcurrent: 2,
      ...settings,
    },
    libraryFolder: dirs.library,
    dataFolder: dirs.data,
    hostFeatures: [],
  };
  const input = (extra = {}) => ({ ...base, directory: dirs.staging, ...extra });
  const track = (id = TRACK_ID) => ({ id, title: "Discovery", artist: "Daft Punk", album: "Discovery", format: "flac" });
  const env = { dirs, world, plugin, hooks: module.hooks, input, track, base };
  const original = module.hooks.moveFile;
  t.after(() => {
    module.hooks.moveFile = original;
  });
  return env;
}

async function downloadTrack(env, id = TRACK_ID) {
  const { pending } = await env.plugin.downloadSource.download(env.input({ result: env.track(id) }));
  return pending;
}

async function downloadAlbum(env, trackCount = 2) {
  const album = {
    artist: "Daft Punk",
    title: "Discovery",
    tracks: Array.from({ length: trackCount }, (_, i) => ({ title: `T${i}`, trackNumber: i + 1, discNumber: 1, durationMs: null })),
  };
  const result = { id: ALBUM_ID, title: "Discovery", artist: "Daft Punk" };
  const { pending } = await env.plugin.downloadSource.downloadAlbum(env.input({ result, album }));
  return pending;
}

const status = (env, id) => env.plugin.downloadSource.status(env.input({ id }));
const stateFile = (env, id) => path.join(env.dirs.data, "jobs", `${id}.json`);
const readState = (env, id) => readJson(stateFile(env, id));
async function patchState(env, id, patch) {
  await fs.writeFile(stateFile(env, id), JSON.stringify({ ...(await readState(env, id)), ...patch }));
}

test("a track downloads through Mornye and is handed over as one file", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  assert.deepEqual(await status(env, id), { done: false });
  assert.equal(env.world.submits.length, 1);
  assert.equal(env.world.submits[0].url, `https://open.spotify.com/track/${TRACK_ID}`);
  assert.equal(env.world.submits[0].quality, "LOSSLESS");
  assert.equal(env.world.submits[0].output_dir, path.join(env.dirs.downloads, id));
  assert.deepEqual(await status(env, id), { done: false });
  env.world.finish("job-1", { files: [["Discovery - Daft Punk.flac", "audio"]] });
  assert.deepEqual(await status(env, id), { done: true, path: "Discovery - Daft Punk.flac" });
  assert.equal(await fs.readFile(path.join(env.dirs.staging, "Discovery - Daft Punk.flac"), "utf8"), "audio");
  await assert.rejects(fs.access(path.join(env.dirs.downloads, id)));
  assert.deepEqual(await status(env, id), { done: true, path: "Discovery - Daft Punk.flac" });
});

test("an album keeps its relative paths and is handed over as a folder", async (t) => {
  const env = await setup(t);
  const id = await downloadAlbum(env, 2);
  await status(env, id);
  await status(env, id);
  env.world.finish("job-1", { files: [["Disc 1/01.flac", "one"], ["Disc 1/02.flac", "two"], ["cover.jpg", "x"]] });
  assert.deepEqual(await status(env, id), { done: true });
  assert.equal(await fs.readFile(path.join(env.dirs.staging, "Disc 1", "02.flac"), "utf8"), "two");
  await assert.rejects(fs.access(path.join(env.dirs.staging, "cover.jpg")));
});

test("a Mornye failure with no audio fails the download with Mornye's text", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await status(env, id);
  env.world.finish("job-1", { status: "failed", error: "Gateway 428: signed request failed" });
  await assert.rejects(status(env, id), /Gateway 428: signed request failed/);
  await assert.rejects(status(env, id), /Gateway 428/);
  await env.plugin.downloadSource.discard(env.input({ id }));
  assert.equal(await readState(env, id), null);
});

test("a job that finishes with no audio file is a failure, not an empty success", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await status(env, id);
  env.world.finish("job-1", { status: "done" });
  await assert.rejects(status(env, id), /finished without an audio file/);
});

test("a failed single track is never handed over, even with a truncated file", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await status(env, id);
  env.world.finish("job-1", { status: "failed", error: "stream broke", files: [["a.flac", "trunc"]] });
  await assert.rejects(status(env, id), /stream broke/);
  assert.equal(await fs.readdir(env.dirs.staging).catch(() => []).then((names) => names.includes("a.flac")), false);
});

test("a cancelled single track with a file fails", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await status(env, id);
  env.world.finish("job-1", { status: "cancelled", files: [["a.flac", "trunc"]] });
  await assert.rejects(status(env, id), /cancelled/);
});

test("a single track past its timeout with a file is cancelled and fails", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t, { settings: { timeoutSeconds: 60 } });
  const id = await downloadTrack(env);
  await status(env, id);
  await fs.writeFile(path.join(env.world.outputs.get("job-1"), "a.flac"), "partial");
  t.mock.timers.setTime(START + 61_000);
  await assert.rejects(status(env, id), /did not finish within 1 minutes/);
  assert.deepEqual(env.world.cancels, ["job-1"]);
});

test("a failed album with some files settles on one poll, then hands over what arrived", async (t) => {
  const env = await setup(t);
  const id = await downloadAlbum(env, 3);
  await status(env, id);
  env.world.finish("job-1", { status: "failed", error: "Track 2 blocked", files: [["01.flac", "one"]] });
  assert.deepEqual(await status(env, id), { done: false });
  assert.deepEqual(await status(env, id), { done: true });
  assert.equal(await fs.readFile(path.join(env.dirs.staging, "01.flac"), "utf8"), "one");
});

test("a failed album with no files throws", async (t) => {
  const env = await setup(t);
  const id = await downloadAlbum(env, 3);
  await status(env, id);
  env.world.finish("job-1", { status: "failed", error: "Blocked" });
  await assert.rejects(status(env, id), /Blocked/);
});

test("a job Mornye no longer knows fails instead of being polled forever", async (t) => {
  const env = await setup(t);
  const id = await downloadAlbum(env, 2);
  await status(env, id);
  env.world.remove("job-1");
  await assert.rejects(status(env, id), /no longer has this download/);
});

test("a timed-out album with files hands over only after Mornye confirms the cancel", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t, { settings: { timeoutSeconds: 60 } });
  const id = await downloadAlbum(env, 1);
  await status(env, id);
  await fs.mkdir(path.join(env.world.outputs.get("job-1"), "Disc"), { recursive: true });
  await fs.writeFile(path.join(env.world.outputs.get("job-1"), "Disc", "01.flac"), "partial");
  t.mock.timers.setTime(START + 61_000);
  assert.deepEqual(await status(env, id), { done: false });
  assert.deepEqual(env.world.cancels, ["job-1"]);
  t.mock.timers.setTime(START + 62_000);
  assert.deepEqual(await status(env, id), { done: false });
  t.mock.timers.setTime(START + 63_000);
  assert.deepEqual(await status(env, id), { done: true });
  assert.equal(await fs.readFile(path.join(env.dirs.staging, "Disc", "01.flac"), "utf8"), "partial");
});

test("a timed-out album whose cancel is never confirmed fails after the grace period", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t, { settings: { timeoutSeconds: 60 } });
  env.world.cancelIgnored = true;
  const id = await downloadAlbum(env, 1);
  await status(env, id);
  await fs.writeFile(path.join(env.world.outputs.get("job-1"), "01.flac"), "partial");
  t.mock.timers.setTime(START + 61_000);
  assert.deepEqual(await status(env, id), { done: false });
  t.mock.timers.setTime(START + 61_000 + 60_000);
  assert.deepEqual(await status(env, id), { done: false });
  t.mock.timers.setTime(START + 61_000 + 121_000);
  await assert.rejects(status(env, id), /did not confirm the cancel/);
  await assert.rejects(fs.access(path.join(env.dirs.staging, "01.flac")));
});

test("Mornye unreachable while submitting is recovered on the next status", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  env.world.down = true;
  assert.deepEqual(await status(env, id), { done: false });
  env.world.down = false;
  assert.deepEqual(await status(env, id), { done: false });
  assert.equal(env.world.submits.length, 0);
  assert.deepEqual(await status(env, id), { done: false });
  assert.equal(env.world.submits.length, 1);
});

test("Mornye unreachable while polling is counted, then recovers", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await status(env, id);
  env.world.down = true;
  for (let i = 0; i < 3; i += 1) assert.deepEqual(await status(env, id), { done: false });
  env.world.down = false;
  assert.deepEqual(await status(env, id), { done: false });
  assert.equal((await readState(env, id)).unreadPolls, 0);
  env.world.finish("job-1", { files: [["a.flac", "audio"]] });
  assert.deepEqual(await status(env, id), { done: true, path: "a.flac" });
});

test("Mornye unreachable for eight checks in a row fails the download", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await status(env, id);
  env.world.down = true;
  for (let i = 0; i < 7; i += 1) assert.deepEqual(await status(env, id), { done: false });
  await assert.rejects(status(env, id), /unreachable/);
});

test("a hanging Mornye call gives up within about 10 s and the download keeps waiting", { timeout: 40_000 }, async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await status(env, id);
  env.world.hang = true;
  const started = Date.now();
  assert.deepEqual(await status(env, id), { done: false });
  assert.ok(Date.now() - started < 15_000, `status took ${Date.now() - started} ms`);
});

test("a slow move runs in the background and does not hold up other downloads", { timeout: 15_000 }, async (t) => {
  const env = await setup(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const original = env.hooks.moveFile;
  env.hooks.moveFile = async (...args) => {
    await gate;
    return original(...args);
  };
  const first = await downloadTrack(env, TRACK_ID);
  const second = await downloadTrack(env, OTHER_TRACK_ID);
  await status(env, first);
  await status(env, second);
  env.world.finish("job-1", { files: [["one.flac", "1"]] });
  assert.deepEqual(await status(env, first), { done: false });
  const started = Date.now();
  assert.deepEqual(await status(env, second), { done: false });
  assert.ok(Date.now() - started < 1000);
  release();
  assert.deepEqual(await status(env, first), { done: true, path: "one.flac" });
});

test("a restart mid-job resumes from the state file in the data folder", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await status(env, id);
  const restarted = (await import(`../index.js?restart=${Date.now()}`)).default;
  assert.deepEqual(await restarted.downloadSource.status(env.input({ id })), { done: false });
  env.world.finish("job-1", { files: [["a.flac", "audio"]] });
  assert.deepEqual(await restarted.downloadSource.status(env.input({ id })), { done: true, path: "a.flac" });
  assert.equal(env.world.submits.length, 1);
});

test("a crash between submitting and saving the job id adopts the job Mornye already has", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  const state = await readState(env, id);
  const jobId = env.world.addJob({ url: `https://open.spotify.com/track/${TRACK_ID}`, outputDir: state.jobFolder });
  await patchState(env, id, { phase: "submitting", submitStartedAt: Date.now() - 1000 });
  assert.deepEqual(await status(env, id), { done: false });
  assert.equal((await readState(env, id)).mornyeId, jobId);
  assert.equal(env.world.submits.length, 0);
  env.world.finish(jobId, { files: [["a.flac", "audio"]] });
  assert.deepEqual(await status(env, id), { done: true, path: "a.flac" });
});

test("a crash must not adopt a job that another download already owns", async (t) => {
  const env = await setup(t);
  const first = await downloadTrack(env);
  await status(env, first);
  const second = await downloadTrack(env);
  await patchState(env, second, { phase: "submitting", submitStartedAt: Date.now() - 1000 });
  assert.deepEqual(await status(env, second), { done: false });
  assert.equal((await readState(env, second)).mornyeId, undefined);
  assert.deepEqual(await status(env, second), { done: false });
  assert.equal(env.world.submits.length, 2);
  assert.equal((await readState(env, second)).mornyeId, "job-2");
});

test("discard during submitting cancels the Mornye job the submit left behind", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  const state = await readState(env, id);
  env.world.addJob({ url: `https://open.spotify.com/track/${TRACK_ID}`, outputDir: state.jobFolder });
  await patchState(env, id, { phase: "submitting", submitStartedAt: Date.now() - 1000 });
  await env.plugin.downloadSource.discard(env.input({ id }));
  assert.deepEqual(env.world.cancels, ["job-1"]);
});

test("a repeated submit that Mornye never records fails the download", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await patchState(env, id, { phase: "submitting", submitStartedAt: Date.now(), submitAttempts: 2 });
  await assert.rejects(status(env, id), /did not accept the download/);
  assert.equal(env.world.submits.length, 0);
});

test("a crash mid-move resumes the move and does not lose the files already moved", async (t) => {
  const env = await setup(t);
  const id = await downloadAlbum(env, 2);
  const state = await readState(env, id);
  await fs.mkdir(state.jobFolder, { recursive: true });
  await fs.writeFile(path.join(state.jobFolder, "b.flac"), "two");
  await fs.mkdir(env.dirs.staging, { recursive: true });
  await fs.writeFile(path.join(env.dirs.staging, "a.flac"), "one");
  await patchState(env, id, { phase: "moving", mornyeId: "job-9", files: ["a.flac", "b.flac"], directory: env.dirs.staging });
  assert.deepEqual(await status(env, id), { done: true });
  assert.equal(await fs.readFile(path.join(env.dirs.staging, "b.flac"), "utf8"), "two");
  await assert.rejects(fs.access(state.jobFolder));
});

test("a move that finds a file gone from both places fails cleanly", async (t) => {
  const env = await setup(t);
  const id = await downloadAlbum(env, 2);
  await patchState(env, id, { phase: "moving", files: ["gone.flac"], directory: env.dirs.staging });
  await assert.rejects(status(env, id), /missing from the download folder/);
});

test("maxConcurrent holds the second download until the first leaves Mornye", async (t) => {
  const env = await setup(t, { settings: { maxConcurrent: 1 } });
  const first = await downloadTrack(env, TRACK_ID);
  const second = await downloadTrack(env, OTHER_TRACK_ID);
  assert.deepEqual(await status(env, first), { done: false });
  assert.deepEqual(await status(env, second), { done: false });
  assert.equal(env.world.submits.length, 1);
  env.world.finish("job-1", { files: [["one.flac", "1"]] });
  assert.deepEqual(await status(env, first), { done: true, path: "one.flac" });
  assert.deepEqual(await status(env, second), { done: false });
  assert.equal(env.world.submits.length, 2);
});

test("a download no longer polled does not hold a Mornye slot", async (t) => {
  const env = await setup(t, { settings: { maxConcurrent: 1 } });
  const first = await downloadTrack(env, TRACK_ID);
  await status(env, first);
  await patchState(env, first, { lastPolledAt: Date.now() - 2 * 60 * 60_000 });
  const second = await downloadTrack(env, OTHER_TRACK_ID);
  assert.deepEqual(await status(env, second), { done: false });
  assert.equal(env.world.submits.length, 2);
});

test("a download that waited an hour for a slot fails, so Aurral can fall back", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t, { settings: { maxConcurrent: 1 } });
  const holder = await downloadTrack(env, TRACK_ID);
  await status(env, holder);
  const waiting = await downloadTrack(env, OTHER_TRACK_ID);
  assert.deepEqual(await status(env, waiting), { done: false });
  t.mock.timers.setTime(START + HOUR + 1000);
  await patchState(env, holder, { submittedAt: START + HOUR, lastPolledAt: START + HOUR });
  await assert.rejects(status(env, waiting), /Waited an hour/);
});

test("sweep removes sf- folders with no state file that are older than 48 h, and keeps recent ones", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t);
  const orphan = path.join(env.dirs.downloads, `sf-${HEX}`);
  const recent = path.join(env.dirs.downloads, `sf-${"f".repeat(32)}`);
  await fs.mkdir(orphan);
  await fs.mkdir(recent);
  const old = new Date(START - 3 * 24 * HOUR);
  await fs.utimes(orphan, old, old);
  const id = await downloadTrack(env);
  await status(env, id);
  await assert.rejects(fs.access(orphan));
  await fs.access(recent);
});

test("a download folder that is not mounted fails at download, not later", async (t) => {
  const env = await setup(t);
  const missing = path.join(path.dirname(env.dirs.library), "not-mounted");
  const settings = { ...env.base.settings, downloadFolder: missing };
  await assert.rejects(env.plugin.downloadSource.download(env.input({ result: env.track(), settings })), /does not exist/);
  await assert.rejects(fs.access(missing));
});

test("test reports Mornye's version after checking providers, services and the folder round trip", async (t) => {
  const env = await setup(t);
  const result = await env.plugin.test(env.input());
  assert.equal(result.message, "Mornye 1.0.5: 1 provider(s), 1 service(s)");
  assert.deepEqual(await fs.readdir(env.dirs.downloads), []);
});

test("test rejects a folder that is not mounted", async (t) => {
  const env = await setup(t);
  const settings = { ...env.base.settings, downloadFolder: path.join(path.dirname(env.dirs.library), "not-mounted") };
  await assert.rejects(env.plugin.test(env.input({ settings })), /does not exist/);
});

test("test rejects a multi-user Mornye", async (t) => {
  const env = await setup(t);
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/api/v1/info")) return Response.json({ version: "1.0.5", multiuser: true });
    return original(url, init);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  await assert.rejects(env.plugin.test(env.input()), /multi-user/);
});

test("search maps Mornye tracks to Aurral results and asks for the Mornye query", async (t) => {
  const env = await setup(t);
  env.world.searchTracks = [
    { id: TRACK_ID, title: "Discovery", artists: "Daft Punk", album: "Discovery", duration_ms: 300_000 },
    { id: "bad", title: "Discovery", artists: "Daft Punk" },
  ];
  const results = await env.plugin.downloadSource.search(
    env.input({ track: { artist: "Daft Punk", title: "Discovery", album: "Discovery", durationMs: 300_000 }, upgrade: null }),
  );
  assert.deepEqual(results, [
    { id: TRACK_ID, title: "Discovery", artist: "Daft Punk", album: "Discovery", durationMs: 300_000, format: "flac" },
  ]);
  assert.equal(env.world.queries[0], "Daft Punk Discovery");
});

test("manual search passes Mornye's results through and uses the typed text", async (t) => {
  const env = await setup(t);
  env.world.searchTracks = [{ id: OTHER_TRACK_ID, title: "Something", artists: "Else" }];
  const results = await env.plugin.downloadSource.search(
    env.input({ track: { artist: "Daft Punk", title: "Discovery" }, upgrade: null, input: "  Something else " }),
  );
  assert.equal(results.length, 1);
  assert.equal(env.world.queries[0], "Something else");
});

test("album search returns matching albums with the track count and year from resolve", async (t) => {
  const env = await setup(t);
  env.world.albums = [{ id: ALBUM_ID, title: "Discovery (Deluxe Edition)", artists: "Daft Punk" }];
  const results = await env.plugin.downloadSource.searchAlbum(
    env.input({ album: { artist: "Daft Punk", title: "Discovery", tracks: [] }, upgrade: null }),
  );
  assert.deepEqual(results, [
    { id: ALBUM_ID, title: "Discovery (Deluxe Edition)", artist: "Daft Punk", format: "flac", trackCount: 2, year: 2001 },
  ]);
});

test("auto quality follows the Aurral profile and asks Mornye for hi-res", async (t) => {
  const env = await setup(t, { settings: { quality: "auto" } });
  env.world.profile = { order: ["flac-hires", "flac-standard"], enabled: ["flac-hires", "flac-standard"], cutoff: "flac-standard" };
  const pending = await env.plugin.downloadSource.download(
    env.input({ result: env.track(), api: { url: "http://aurral.test/api", key: "k" } }),
  );
  await status(env, pending.pending);
  assert.equal(env.world.submits[0].quality, "HI_RES_LOSSLESS");
});

test("auto quality falls back to standard FLAC when Aurral's profile is unavailable", async (t) => {
  const env = await setup(t, { settings: { quality: "auto" } });
  const pending = await env.plugin.downloadSource.download(
    env.input({ result: env.track(), api: { url: "http://aurral.test/api", key: "k" } }),
  );
  await status(env, pending.pending);
  assert.equal(env.world.submits[0].quality, "LOSSLESS");
});

test("an upgrade from standard FLAC is not searched for standard quality", async (t) => {
  const env = await setup(t);
  const results = await env.plugin.downloadSource.search(
    env.input({ track: { artist: "Daft Punk", title: "Discovery" }, upgrade: { currentTier: "flac-standard" } }),
  );
  assert.deepEqual(results, []);
  assert.deepEqual(env.world.queries, []);
});

test("download refuses a bad id and a download folder inside the library", async (t) => {
  const env = await setup(t);
  await assert.rejects(env.plugin.downloadSource.download(env.input({ result: { id: "../../x" } })), /Not a Spotify id/);
  const settings = { ...env.base.settings, downloadFolder: path.join(env.dirs.library, "inside") };
  await assert.rejects(env.plugin.downloadSource.download(env.input({ result: env.track(), settings })), /overlap/);
});

test("status refuses an id that is not a plugin job id", async (t) => {
  const env = await setup(t);
  await assert.rejects(status(env, "../../etc"), /Unknown download/);
});

const HANG_FREE = { timeout: 20_000 };
const gone = (file) => assert.rejects(fs.access(file));
const stagingFor = (env, id) => path.join(env.dirs.staging, id);
const statusIn = (env, id, plugin = env.plugin) =>
  plugin.downloadSource.status(env.input({ id, directory: stagingFor(env, id) }));

async function twoFinishedDownloads(t) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t);
  const first = await downloadTrack(env, TRACK_ID);
  const second = await downloadTrack(env, OTHER_TRACK_ID);
  await statusIn(env, first);
  await statusIn(env, second);
  env.world.finish("job-1", { files: [["a.flac", "A"]] });
  env.world.finish("job-2", { files: [["b.flac", "B"]] });
  t.mock.timers.setTime(START + 61 * 60_000);
  return { env, first, second };
}

test("after an hour of downtime, finished downloads polled one by one are all handed over", HANG_FREE, async (t) => {
  const { env, first, second } = await twoFinishedDownloads(t);
  assert.deepEqual(await statusIn(env, first), { done: true, path: "a.flac" });
  assert.deepEqual(await statusIn(env, second), { done: true, path: "b.flac" });
});

test("after an hour of downtime, finished downloads polled at once are all handed over", HANG_FREE, async (t) => {
  const { env, first, second } = await twoFinishedDownloads(t);
  assert.deepEqual(await Promise.all([statusIn(env, first), statusIn(env, second)]), [
    { done: true, path: "a.flac" },
    { done: true, path: "b.flac" },
  ]);
});

async function abandoned(t, hours, patch = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t);
  const old = await downloadTrack(env, TRACK_ID);
  await status(env, old);
  const { jobFolder } = await readState(env, old);
  await patchState(env, old, { lastPolledAt: START - hours * HOUR, ...patch });
  const fresh = await downloadTrack(env, OTHER_TRACK_ID);
  await status(env, fresh);
  return { env, old, jobFolder };
}

test("a download unpolled for 47 hours is kept", HANG_FREE, async (t) => {
  const { env, old, jobFolder } = await abandoned(t, 47);
  assert.equal((await readState(env, old)).phase, "running");
  await fs.access(jobFolder);
  assert.deepEqual(env.world.cancels, []);
});

test("a download unpolled for 49 hours is expired: job cancelled, files and state removed", HANG_FREE, async (t) => {
  const { env, old, jobFolder } = await abandoned(t, 49);
  assert.deepEqual(env.world.cancels, ["job-1"]);
  assert.equal(await readState(env, old), null);
  await gone(jobFolder);
});

test("an abandoned moving state with no move running is expired too", HANG_FREE, async (t) => {
  const { env, old, jobFolder } = await abandoned(t, 49, { phase: "moving", files: ["x.flac"], directory: "/nowhere" });
  assert.equal(await readState(env, old), null);
  await gone(jobFolder);
});

test("a finished state is kept while it was polled recently, however old it is", HANG_FREE, async (t) => {
  const patch = { phase: "handed", answer: { done: true }, createdAt: START - 100 * HOUR };
  const { env, old } = await abandoned(t, 1, patch);
  assert.equal((await readState(env, old)).phase, "handed");
});

test("downloads polled at once after two days expire neither themselves nor each other", HANG_FREE, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t);
  const first = await downloadTrack(env, TRACK_ID);
  const second = await downloadTrack(env, OTHER_TRACK_ID);
  await statusIn(env, first);
  await statusIn(env, second);
  env.world.finish("job-1", { files: [["a.flac", "A"]] });
  env.world.finish("job-2", { files: [["b.flac", "B"]] });
  t.mock.timers.setTime(START + 49 * HOUR);
  assert.deepEqual(await Promise.all([statusIn(env, first), statusIn(env, second)]), [
    { done: true, path: "a.flac" },
    { done: true, path: "b.flac" },
  ]);
});

function gateMoves(t, env) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const original = env.hooks.moveFile;
  env.hooks.moveFile = async (...args) => {
    await gate;
    return original(...args);
  };
  return release;
}

test("expiry leaves a download whose move is running", HANG_FREE, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t);
  const release = gateMoves(t, env);
  const moving = await downloadTrack(env, TRACK_ID);
  await statusIn(env, moving);
  env.world.finish("job-1", { files: [["a.flac", "A"]] });
  assert.deepEqual(await statusIn(env, moving), { done: false });
  t.mock.timers.setTime(START + 49 * HOUR);
  const other = await downloadTrack(env, OTHER_TRACK_ID);
  await statusIn(env, other);
  assert.equal((await readState(env, moving)).phase, "moving");
  release();
  assert.deepEqual(await statusIn(env, moving), { done: true, path: "a.flac" });
});

test("a download that waited over an hour still takes a free slot", HANG_FREE, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t);
  const id = await downloadTrack(env);
  t.mock.timers.setTime(START + HOUR + 1000);
  assert.deepEqual(await status(env, id), { done: false });
  assert.equal(env.world.submits.length, 1);
});

test("two recoveries of the same track never share a Mornye job", async (t) => {
  const env = await setup(t);
  const first = await downloadTrack(env);
  const second = await downloadTrack(env);
  env.world.addJob({ url: `https://open.spotify.com/track/${TRACK_ID}`, outputDir: (await readState(env, first)).jobFolder });
  for (const id of [first, second]) await patchState(env, id, { phase: "submitting", submitStartedAt: Date.now() - 1000 });
  await Promise.all([status(env, first), status(env, second)]);
  const ids = [(await readState(env, first)).mornyeId, (await readState(env, second)).mornyeId];
  assert.deepEqual(ids.filter(Boolean), ["job-1"]);
});

test("test asks Mornye's three read-only questions at once, to stay within 30 s", { timeout: 5_000 }, async (t) => {
  const env = await setup(t);
  const fake = globalThis.fetch;
  const held = [];
  globalThis.fetch = async (url, init) => {
    if (!/info|extensions|get_download_services/.test(String(url))) return fake(url, init);
    await new Promise((resolve) => {
      held.push(resolve);
      if (held.length === 3) for (const release of held) release();
    });
    return fake(url, init);
  };
  t.after(() => {
    globalThis.fetch = fake;
  });
  assert.match((await env.plugin.test(env.input())).message, /Mornye 1\.0\.5/);
});

test("searches get 20 s from Mornye, other calls 10 s", async (t) => {
  const env = await setup(t);
  const timeouts = t.mock.method(AbortSignal, "timeout");
  const last = () => timeouts.mock.calls.at(-1).arguments[0];
  await env.plugin.downloadSource.search(env.input({ track: { artist: "a", title: "b" }, upgrade: null }));
  assert.equal(last(), 20_000);
  await env.plugin.downloadSource.searchAlbum(env.input({ album: { artist: "a", title: "b" }, upgrade: null }));
  assert.equal(last(), 20_000);
  await status(env, await downloadTrack(env));
  assert.equal(last(), 10_000);
});

const restart = async () => (await import(`../index.js?restart=${Math.random()}`)).default;

async function restartable(t, { album = false } = {}) {
  const env = await setup(t);
  const id = album ? await downloadAlbum(env, 2) : await downloadTrack(env);
  return { env, id };
}

test("restart while waiting: the download is submitted", async (t) => {
  const { env, id } = await restartable(t);
  assert.deepEqual(await statusIn(env, id, await restart()), { done: false });
  assert.equal(env.world.submits.length, 1);
});

test("restart while submitting with no job at Mornye: it submits again", async (t) => {
  const { env, id } = await restartable(t);
  await patchState(env, id, { phase: "submitting", submitStartedAt: Date.now() });
  const plugin = await restart();
  assert.deepEqual(await statusIn(env, id, plugin), { done: false });
  assert.deepEqual(await statusIn(env, id, plugin), { done: false });
  assert.equal(env.world.submits.length, 1);
});

test("restart while settling a failed album: the second listing hands it over", async (t) => {
  const { env, id } = await restartable(t, { album: true });
  await statusIn(env, id);
  env.world.finish("job-1", { status: "failed", files: [["1.flac", "1"]] });
  assert.deepEqual(await statusIn(env, id), { done: false });
  assert.deepEqual(await statusIn(env, id, await restart()), { done: true });
});

test("restart while waiting for a cancel: the grace period still applies", HANG_FREE, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t, { settings: { timeoutSeconds: 60 } });
  env.world.cancelIgnored = true;
  const id = await downloadAlbum(env, 1);
  await statusIn(env, id);
  await fs.writeFile(path.join(env.world.outputs.get("job-1"), "1.flac"), "1");
  t.mock.timers.setTime(START + 61_000);
  await statusIn(env, id);
  t.mock.timers.setTime(START + 61_000 + 121_000);
  await assert.rejects(statusIn(env, id, await restart()), /did not confirm the cancel/);
});

test("restart after handover or failure: the same answer is repeated", async (t) => {
  const env = await setup(t);
  const done = await downloadTrack(env, TRACK_ID);
  const failed = await downloadTrack(env, OTHER_TRACK_ID);
  await statusIn(env, done);
  await statusIn(env, failed);
  env.world.finish("job-1", { files: [["a.flac", "A"]] });
  env.world.finish("job-2", { status: "failed", error: "Blocked" });
  await statusIn(env, done);
  await assert.rejects(statusIn(env, failed), /Blocked/);
  const plugin = await restart();
  assert.deepEqual(await statusIn(env, done, plugin), { done: true, path: "a.flac" });
  await assert.rejects(statusIn(env, failed, plugin), /Blocked/);
});

test("recovery does not claim the job of a submit still awaiting its answer", HANG_FREE, async (t) => {
  const env = await setup(t);
  const submitting = await downloadTrack(env);
  const recovering = await downloadTrack(env);
  await patchState(env, recovering, { phase: "submitting", submitStartedAt: Date.now() });
  const fake = globalThis.fetch;
  let listed;
  let answer;
  const listRequested = new Promise((resolve) => (listed = resolve));
  const submitAnswered = new Promise((resolve) => (answer = resolve));
  let submitReached;
  const submitted = new Promise((resolve) => (submitReached = resolve));
  globalThis.fetch = async (url, init = {}) => {
    const isJobs = String(url).endsWith("/api/v1/downloads");
    if (isJobs && init.method === "POST") {
      const response = await fake(url, init);
      submitReached();
      await submitAnswered;
      return response;
    }
    if (isJobs) {
      listed();
      await submitted;
      return fake(url, init);
    }
    return fake(url, init);
  };
  t.after(() => {
    globalThis.fetch = fake;
  });
  const second = status(env, recovering);
  await listRequested;
  const first = status(env, submitting);
  await second;
  answer();
  await first;
  assert.equal((await readState(env, recovering)).mornyeId, undefined);
  assert.equal((await readState(env, submitting)).mornyeId, "job-1");
});

test("a data folder that can't be listed never turns job folders into orphans", HANG_FREE, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const env = await setup(t);
  const id = await downloadTrack(env);
  const orphan = path.join(env.dirs.downloads, `sf-${HEX}`);
  await fs.mkdir(orphan);
  const old = new Date(START - 3 * 24 * HOUR);
  await fs.utimes(orphan, old, old);
  const readdir = fs.readdir;
  t.mock.method(fs, "readdir", async (folder, ...rest) => {
    if (folder !== path.join(env.dirs.data, "jobs")) return readdir(folder, ...rest);
    throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
  });
  await status(env, id).catch(() => {});
  await fs.access(orphan);
});

test("a full disk does not lose a finished answer", async (t) => {
  const env = await setup(t);
  const id = await downloadTrack(env);
  await patchState(env, id, { phase: "handed", answer: { done: true, path: "a.flac" } });
  t.mock.method(fs, "writeFile", async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  });
  assert.deepEqual(await status(env, id), { done: true, path: "a.flac" });
});

test("status after discarding a download whose move is still copying says it is unknown", { timeout: 30_000 }, async (t) => {
  const env = await setup(t);
  const release = gateMoves(t, env);
  const id = await downloadTrack(env);
  await statusIn(env, id);
  env.world.finish("job-1", { files: [["a.flac", "A"]] });
  await statusIn(env, id);
  await env.plugin.downloadSource.discard(env.input({ id }));
  await assert.rejects(statusIn(env, id), /no longer known/);
  release();
});
