import fs from "node:fs/promises";
import path from "node:path";
import { createMornye, readAurralQualityProfile } from "./lib/client.js";
import { config } from "./lib/config.js";
import { checkDownloadFolder, moveFile, readJson, requireFolder, writeJsonAtomic } from "./lib/files.js";
import { jobTimeoutMs, newPendingId } from "./lib/jobs.js";
import { createLifecycle } from "./lib/lifecycle.js";
import { albumDetails, pickAlbums, pickTracks, spotifyUrl, trackQuery } from "./lib/match.js";
import { mornyeQuality } from "./lib/quality.js";
import { saveState } from "./lib/store.js";

// Test seam: lets a test slow down a file move.
export const hooks = { moveFile };
const lifecycle = createLifecycle(hooks);

const QUALITY_TTL_MS = 5 * 60_000;
const ALBUM_RESOLVE_LIMIT = 3;
// No album details are asked for past this, so a search stays within Aurral's 60 s.
const SEARCH_BUDGET_MS = 25_000;

async function targetQuality(input, cfg, upgrade) {
  const profile = cfg.quality === "auto" ? await aurralProfile(input) : undefined;
  return mornyeQuality({ setting: cfg.quality, profile, upgrade });
}

// Reads Aurral's quality profile with a short cache. If Aurral can't answer, the last
// stored profile is used; with none, the caller falls back to standard FLAC.
async function aurralProfile(input) {
  const file = path.join(input.dataFolder, "quality.json");
  const stored = await readJson(file).catch(() => null);
  if (stored && Date.now() - stored.fetchedAt < QUALITY_TTL_MS) return stored.profile;
  if (!input.api) return undefined;
  try {
    const profile = await readAurralQualityProfile(input.api);
    await writeJsonAtomic(file, { fetchedAt: Date.now(), profile });
    return profile;
  } catch {
    return stored?.profile;
  }
}

async function search(input) {
  const cfg = config(input);
  const manual = typeof input.input === "string" && input.input.trim() !== "";
  if (!(await targetQuality(input, cfg, input.upgrade ?? null))) return [];
  const query = manual ? input.input.trim() : trackQuery(input.track);
  if (!query) return [];
  const tracks = await createMornye(cfg).search(query, manual ? 50 : 20);
  return pickTracks(input.track ?? {}, tracks, { manual });
}

async function searchAlbum(input) {
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  const cfg = config(input);
  const manual = typeof input.input === "string" && input.input.trim() !== "";
  if (!(await targetQuality(input, cfg, input.upgrade ?? null))) return [];
  const album = input.album;
  const query = manual ? input.input.trim() : [album.artist, album.title].filter(Boolean).join(" ");
  if (!query) return [];
  const client = createMornye(cfg);
  const picked = pickAlbums(album, await client.searchAlbums(query, 10), { manual });
  const details = await Promise.all(
    picked.slice(0, ALBUM_RESOLVE_LIMIT).map((result) =>
      Date.now() < deadline
        ? client
            .resolve(spotifyUrl("album", result.id))
            .then(albumDetails)
            .catch(() => ({}))
        : {},
    ),
  );
  return picked.map((result, index) => ({ ...result, ...(details[index] ?? {}) }));
}

async function download(input, kind, result, trackCount) {
  const cfg = config(input);
  const url = spotifyUrl(kind, result.id);
  const folderError = checkDownloadFolder(cfg.downloadFolder, input.libraryFolder);
  if (folderError) throw new Error(folderError);
  await requireFolder(cfg.downloadFolder);
  const quality = await targetQuality(input, cfg, null);
  if (!quality) throw new Error("The Aurral quality profile enables no FLAC tier");
  const id = newPendingId();
  const now = Date.now();
  await saveState(input.dataFolder, {
    id,
    phase: "waiting",
    kind,
    spotifyId: result.id,
    url,
    quality,
    services: cfg.services,
    downloadFolder: cfg.downloadFolder,
    jobFolder: path.join(cfg.downloadFolder, id),
    timeoutMs: jobTimeoutMs(cfg.timeoutSeconds, trackCount),
    createdAt: now,
    waitingSince: now,
    lastPolledAt: now,
    unreadPolls: 0,
    submitAttempts: 0,
  });
  return { pending: id };
}

function downloadTrack(input) {
  return download(input, "track", input.result, 1);
}

function downloadAlbum(input) {
  const trackCount = input.album?.tracks?.length || input.result.trackCount || 1;
  return download(input, "album", input.result, trackCount);
}

async function test(input) {
  const cfg = config(input);
  const folderError = checkDownloadFolder(cfg.downloadFolder, input.libraryFolder);
  if (folderError) throw new Error(folderError);
  await requireFolder(cfg.downloadFolder);
  const client = createMornye(cfg);
  // Together, because Aurral allows Test only 30 s.
  const [info, extensions, services] = await Promise.all([client.info(), client.extensions(), client.services()]);
  if (info.multiuser) throw new Error("Mornye runs in multi-user mode; Aurral needs a single-user Mornye");
  const providers = extensions.providers ?? [];
  const installed = providers.filter((provider) => provider.installed).length;
  if (!installed) throw new Error("Mornye has no installed provider yet");
  if (!services.length) throw new Error("Mornye lists no download services");
  await roundTrip(cfg, client);
  return { message: `Mornye ${info.version}: ${installed} provider(s), ${services.length} service(s)` };
}

async function roundTrip(cfg, client) {
  const probe = path.join(cfg.downloadFolder, `.aurral-spotiflac-test-${Date.now()}`);
  await fs.writeFile(probe, "test");
  try {
    await client.scan(cfg.downloadFolder);
  } finally {
    await fs.rm(probe, { force: true });
  }
}

export default {
  test,
  downloadSource: {
    search,
    searchAlbum,
    download: downloadTrack,
    downloadAlbum,
    status: lifecycle.status,
    discard: lifecycle.discard,
  },
};
