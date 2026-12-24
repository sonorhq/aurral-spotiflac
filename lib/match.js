// Matching is deliberately strict: Aurral verifies the downloaded file, so a
// wrong-version or wrong-artist result only costs a download.

const SPOTIFY_ID = /^[A-Za-z0-9]{10,40}$/;
const TEXT_LIMIT = 500;
const AUTO_LIMIT = 10;
const MANUAL_LIMIT = 50;
const DURATION_TOLERANCE_MS = 10_000;
const VERSION_MARKERS = ["live", "remix", "acoustic", "instrumental", "karaoke", "demo", "edit"];
// A credit runs from "feat." to the next bracket or " - ", so a version after it is kept.
const FEAT_CREDIT = /(?<=[\s([])(?:feat|ft|featuring)\b(?:(?!\s-\s)[^()[\]])*/gi;
// A longer title may only add these words to a shorter one, e.g. "Song - Remastered".
const HARMLESS_SUFFIX =
  /^(?:(?:remaster(?:ed)?|deluxe|expanded|anniversary|edition|version|single|album|original|explicit|bonus|tracks?|mono|stereo|\d{4}|\d+(?:st|nd|rd|th))(?:\s|$))+$/;
const PRIMARY_SPLIT = /\s*,\s*|\s+(?:feat\.?|ft\.?|featuring|with|x|&|and)\s+/i;

export function normalize(text) {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function isSpotifyId(id) {
  return typeof id === "string" && SPOTIFY_ID.test(id);
}

export function spotifyUrl(kind, id) {
  if (kind !== "track" && kind !== "album") throw new Error(`Unknown Spotify kind: ${kind}`);
  if (!isSpotifyId(id)) throw new Error("Not a Spotify id");
  return `https://open.spotify.com/${kind}/${id}`;
}

export function trackQuery(request) {
  return [request.artist, request.title]
    .map((part) => String(part ?? "").trim())
    .filter(Boolean)
    .join(" ") || null;
}

export function pickTracks(request, rawTracks, { manual = false } = {}) {
  const candidates = rawTracks.map(toTrackResult).filter(Boolean);
  if (manual) return candidates.slice(0, MANUAL_LIMIT);
  if (!String(request.title ?? "").trim()) return [];
  const matches = candidates.filter(
    (track) =>
      sameTitle(track.title, request.title) &&
      sameMarkers(track.title, request.title) &&
      hasArtist(track.artist, request.artist) &&
      durationClose(track.durationMs, request.durationMs),
  );
  return matches.sort((a, b) => compareRank(a, b, request)).slice(0, AUTO_LIMIT);
}

export function pickAlbums(request, rawAlbums, { manual = false } = {}) {
  const candidates = rawAlbums.map(toAlbumResult).filter(Boolean);
  if (manual) return candidates.slice(0, MANUAL_LIMIT);
  if (!String(request.title ?? "").trim()) return [];
  return candidates
    .filter(
      (album) =>
        sameTitle(album.title, request.title) &&
        sameMarkers(album.title, request.title) &&
        hasArtist(album.artist, request.artist),
    )
    .slice(0, AUTO_LIMIT);
}

// Only the top albums are resolved, to keep a search within Aurral's time limit.
export function albumDetails(resolved) {
  const trackCount = Number.isInteger(resolved?.total) ? resolved.total : null;
  const date = resolved?.tracks?.find((track) => track.release_date)?.release_date ?? "";
  const year = /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null;
  return { trackCount, year };
}

function toTrackResult(raw) {
  const id = raw?.id;
  const title = clip(raw?.title);
  const artist = clip(raw?.artists || raw?.album_artist);
  if (!isSpotifyId(id) || !title || !artist) return null;
  return {
    id,
    title,
    artist,
    album: clip(raw.album) || null,
    // Mornye reports 0 when it doesn't know the length.
    durationMs: isNumber(raw.duration_ms) && raw.duration_ms > 0 ? raw.duration_ms : null,
    format: "flac",
  };
}

function toAlbumResult(raw) {
  const id = raw?.id;
  const title = clip(raw?.title);
  const artist = clip(raw?.artists);
  if (!isSpotifyId(id) || !title || !artist) return null;
  return { id, title, artist, format: "flac" };
}

function clip(value) {
  return String(value ?? "").trim().slice(0, TEXT_LIMIT);
}

function titleCore(text) {
  return normalize(String(text ?? "").replace(FEAT_CREDIT, " "));
}

// Titles with no letters or digits fall back to comparing their raw text.
function sameTitle(candidate, wanted) {
  const a = titleCore(candidate);
  const b = titleCore(wanted);
  if (!a || !b) return rawKey(candidate) === rawKey(wanted);
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return long.startsWith(`${short} `) && HARMLESS_SUFFIX.test(long.slice(short.length + 1));
}

function rawKey(text) {
  return String(text ?? "").trim().toLowerCase();
}

function markersOf(title) {
  const words = new Set(titleCore(title).split(" "));
  return VERSION_MARKERS.filter((marker) => words.has(marker));
}

function sameMarkers(candidate, wanted) {
  return markersOf(candidate).join() === markersOf(wanted).join();
}

// Credits are compared without "and", so "&" and "and" spellings agree.
function artistKey(text) {
  return normalize(text)
    .split(" ")
    .filter((word) => word && word !== "and")
    .join(" ");
}

function primaryArtist(text) {
  return String(text ?? "").split(PRIMARY_SPLIT)[0];
}

// Mornye joins credits with commas, and a name can contain a comma too, so the
// requested name may match any run of consecutive credits. Failing that, a
// "feat." request matches when its primary artist is one of the credits.
function hasArtist(credits, wanted) {
  if (!rawKey(wanted)) return true;
  const target = artistKey(wanted);
  if (!target) return rawCredit(credits, wanted);
  const parts = String(credits ?? "").split(",").map(artistKey).filter(Boolean);
  for (let start = 0; start < parts.length; start += 1) {
    let joined = "";
    for (let end = start; end < parts.length; end += 1) {
      joined = joined ? `${joined} ${parts[end]}` : parts[end];
      if (joined === target) return true;
    }
  }
  const primary = primaryArtist(wanted);
  return artistKey(primary) ? parts.includes(artistKey(primary)) : rawCredit(credits, primary);
}

// Names made only of symbols, like "!!!", have no key and are compared as written.
function rawCredit(credits, wanted) {
  return [credits, ...String(credits ?? "").split(",")].some((credit) => rawKey(credit) === rawKey(wanted));
}

function durationClose(candidateMs, wantedMs) {
  if (!isNumber(candidateMs) || !isNumber(wantedMs)) return true;
  return Math.abs(candidateMs - wantedMs) <= DURATION_TOLERANCE_MS;
}

function gapOf(track, request) {
  if (!isNumber(track.durationMs) || !isNumber(request.durationMs)) return Infinity;
  return Math.abs(track.durationMs - request.durationMs);
}

function compareRank(a, b, request) {
  const gapA = gapOf(a, request);
  const gapB = gapOf(b, request);
  if (gapA !== gapB) return gapA < gapB ? -1 : 1;
  const wantedAlbum = normalize(request.album);
  const sameAlbum = (track) => wantedAlbum !== "" && normalize(track.album) === wantedAlbum;
  return Number(sameAlbum(b)) - Number(sameAlbum(a));
}

function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
