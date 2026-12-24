import { test } from "node:test";
import assert from "node:assert/strict";
import { albumDetails, normalize, pickAlbums, pickTracks, spotifyUrl, trackQuery } from "../lib/match.js";

const ID = "4uLU6hMCjMI75M1A2tKUQC";
const track = (overrides = {}) => ({
  id: ID,
  title: "Discovery",
  artists: "Daft Punk",
  album: "Discovery",
  duration_ms: 300_000,
  ...overrides,
});
const request = (overrides = {}) => ({
  artist: "Daft Punk",
  title: "Discovery",
  album: "Discovery",
  durationMs: 300_000,
  ...overrides,
});

test("normalize folds case, accents and punctuation", () => {
  assert.equal(normalize("  Beyoncé — Halo!  "), "beyonce halo");
});

test("trackQuery joins artist and title and skips empty parts", () => {
  assert.equal(trackQuery({ artist: "Daft Punk", title: "One More Time" }), "Daft Punk One More Time");
  assert.equal(trackQuery({ artist: null, title: "One More Time" }), "One More Time");
  assert.equal(trackQuery({ artist: null, title: null }), null);
});

test("spotifyUrl rebuilds the URL from a valid id and rejects anything else", () => {
  assert.equal(spotifyUrl("track", ID), `https://open.spotify.com/track/${ID}`);
  assert.equal(spotifyUrl("album", ID), `https://open.spotify.com/album/${ID}`);
  assert.throws(() => spotifyUrl("track", "../etc"), /Not a Spotify id/);
  assert.throws(() => spotifyUrl("track", "https://evil.example/x"), /Not a Spotify id/);
  assert.throws(() => spotifyUrl("playlist", ID), /Unknown Spotify kind/);
});

test("pickTracks keeps the right version and drops a live take", () => {
  const picked = pickTracks(request(), [track({ id: "aaaaaaaaaaaa", title: "Discovery (Live)" }), track()]);
  assert.deepEqual(
    picked.map((result) => result.id),
    [ID],
  );
});

test("pickTracks accepts a remaster but rejects a different artist", () => {
  const picked = pickTracks(request(), [
    track({ id: "bbbbbbbbbbbb", title: "Discovery - Remastered 2021" }),
    track({ id: "cccccccccccc", artists: "Someone Else" }),
  ]);
  assert.deepEqual(
    picked.map((result) => result.id),
    ["bbbbbbbbbbbb"],
  );
});

test("pickTracks matches any credited artist in a comma-joined list", () => {
  const picked = pickTracks(request({ artist: "Pharrell Williams" }), [
    track({ artists: "Daft Punk, Pharrell Williams" }),
  ]);
  assert.equal(picked.length, 1);
});

test("pickTracks drops a result whose duration is more than 10 s away", () => {
  assert.deepEqual(pickTracks(request(), [track({ duration_ms: 311_000 })]), []);
  assert.equal(pickTracks(request(), [track({ duration_ms: 309_000 })]).length, 1);
});

test("pickTracks keeps a result with unknown duration", () => {
  assert.equal(pickTracks(request(), [track({ duration_ms: null })]).length, 1);
});

test("pickTracks ranks by duration gap, then same album", () => {
  const picked = pickTracks(request(), [
    track({ id: "dddddddddddd", duration_ms: 305_000, album: "Discovery" }),
    track({ id: "eeeeeeeeeeee", duration_ms: 300_500, album: "Compilation" }),
    track({ id: "ffffffffffff", duration_ms: 300_500, album: "Discovery" }),
  ]);
  assert.deepEqual(
    picked.map((result) => result.id),
    ["ffffffffffff", "eeeeeeeeeeee", "dddddddddddd"],
  );
});

test("pickTracks drops results with bad ids and caps automatic results at 10", () => {
  const many = Array.from({ length: 15 }, (_, index) =>
    track({ id: `track${String(index).padStart(10, "0")}` }),
  );
  const picked = pickTracks(request(), [...many, track({ id: "../../bad" })]);
  assert.equal(picked.length, 10);
  assert.ok(picked.every((result) => /^[A-Za-z0-9]{10,40}$/.test(result.id)));
});

test("a duration of 0 means unknown, not a real length", () => {
  assert.equal(pickTracks(request(), [track({ duration_ms: 0 })]).length, 1);
});

test("a feat. credit in the title does not stop a match", () => {
  const picked = pickTracks(request({ title: "Song - Remastered 2011", artist: "A" }), [
    track({ id: "bbbbbbbbbbbb", title: "Song (feat. X)", artists: "A" }),
  ]);
  assert.equal(picked.length, 1);
  const remix = pickTracks(request({ title: "Song - Remix", artist: "A" }), [
    track({ id: "cccccccccccc", title: "Song (feat. X) [Remix]", artists: "A" }),
  ]);
  assert.equal(remix.length, 1);
});

test("a title that only adds an unrelated word is not a match", () => {
  for (const title of ["Song 2", "Song Extended Mix", "Song Sped Up", "Song Remixed", "Song (Cover)"]) {
    assert.deepEqual(pickTracks(request({ title: "Song", artist: "A" }), [track({ title, artists: "A" })]), [], title);
  }
});

test("harmless suffixes still match: remasters, deluxe and mono", () => {
  for (const title of ["Song - Remastered", "Song (2011 Remaster)", "Song (Deluxe Edition)", "Song - Mono"]) {
    assert.equal(pickTracks(request({ title: "Song", artist: "A" }), [track({ title, artists: "A" })]).length, 1, title);
  }
});

test("titles made only of symbols match on their raw text", () => {
  assert.equal(pickTracks(request({ title: "÷", artist: "A" }), [track({ title: "÷", artists: "A" })]).length, 1);
  assert.equal(pickTracks(request({ title: "???", artist: "A" }), [track({ title: "???", artists: "A" })]).length, 1);
  assert.deepEqual(pickTracks(request({ title: "???", artist: "A" }), [track({ title: "!!!", artists: "A" })]), []);
});

test("artists with a comma in their name match their own credit", () => {
  assert.equal(pickTracks(request({ artist: "Tyler, The Creator" }), [track({ artists: "Tyler, The Creator" })]).length, 1);
  assert.equal(pickTracks(request({ artist: "Earth, Wind & Fire" }), [track({ artists: "Earth, Wind & Fire" })]).length, 1);
});

test("a joined name matches the comma-separated credits it is made of", () => {
  assert.equal(pickTracks(request({ artist: "Queen & David Bowie" }), [track({ artists: "Queen, David Bowie" })]).length, 1);
  assert.equal(pickTracks(request({ artist: "Simon and Garfunkel" }), [track({ artists: "Simon & Garfunkel" })]).length, 1);
});

test("a featuring request matches by its primary artist", () => {
  const picked = pickTracks(request({ artist: "Daft Punk feat. Pharrell Williams" }), [
    track({ artists: "Daft Punk, Pharrell Williams" }),
  ]);
  assert.equal(picked.length, 1);
});

test("an unrelated artist that shares one word does not match", () => {
  assert.deepEqual(pickTracks(request({ artist: "Daft Punk" }), [track({ artists: "Punk, Other" })]), []);
});

test("pickTracks returns nothing without a title", () => {
  assert.deepEqual(pickTracks(request({ title: null }), [track()]), []);
});

test("pickTracks in manual mode passes every valid result through unfiltered", () => {
  const picked = pickTracks(request({ title: "Something else" }), [track(), track({ id: "bbbbbbbbbbbb", artists: "X" })], {
    manual: true,
  });
  assert.equal(picked.length, 2);
});

test("pickTracks clips long text to Aurral's 500-character limit", () => {
  const long = "x".repeat(800);
  const [result] = pickTracks({ title: "x".repeat(800) }, [track({ title: long, artists: long, album: long })], {
    manual: true,
  });
  assert.equal(result.title.length, 500);
  assert.equal(result.artist.length, 500);
  assert.equal(result.album.length, 500);
});

test("pickAlbums matches the title and artist, and drops a version mismatch", () => {
  const albums = [
    { id: ID, title: "Discovery (Deluxe Edition)", artists: "Daft Punk" },
    { id: "bbbbbbbbbbbb", title: "Discovery (Live)", artists: "Daft Punk" },
    { id: "cccccccccccc", title: "Discovery", artists: "Other" },
  ];
  const picked = pickAlbums({ title: "Discovery", artist: "Daft Punk" }, albums);
  assert.deepEqual(
    picked.map((result) => result.id),
    [ID],
  );
});

test("pickAlbums manual mode skips matching", () => {
  assert.equal(pickAlbums({ title: "Other" }, [{ id: ID, title: "Discovery", artists: "X" }], { manual: true }).length, 1);
});

test("albumDetails reads track count and year from a resolve answer", () => {
  assert.deepEqual(
    albumDetails({ total: 14, tracks: [{ release_date: "" }, { release_date: "2001-03-07" }] }),
    { trackCount: 14, year: 2001 },
  );
  assert.deepEqual(albumDetails(null), { trackCount: null, year: null });
});

const accepts = (title, candidate, artist = "A", credits = "A") =>
  pickTracks({ title, artist }, [track({ title: candidate, artists: credits })]).length === 1;

test("an unbracketed feat. credit does not swallow the version after it", () => {
  for (const other of ["Song feat. X - Live", "Song feat. X - Remix", "Song ft. X (Acoustic)", "Song (Remix feat. X)", "Song (feat. X - Live)"]) {
    assert.equal(accepts("Song", other), false, other);
  }
  for (const same of ["Song feat. X", "Song (feat. X)", "Song feat. X - Remastered"]) assert.equal(accepts("Song", same), true, same);
});

test("harmless release suffixes are accepted", () => {
  const suffixes = ["Single Version", "Album Version", "Original Version", "Expanded Edition", "20th Anniversary Edition", "Explicit", "Bonus Track", "Bonus Tracks"];
  for (const suffix of suffixes) assert.equal(accepts("Song", `Song - ${suffix}`), true, suffix);
  assert.equal(accepts("Song", "Song - Single Version Edit"), false);
});

test("an artist made only of symbols matches only itself", () => {
  assert.equal(accepts("Song", "Song", "!!!", "Someone Else"), false);
  assert.equal(accepts("Song", "Song", "!!!", "!!!"), true);
  assert.equal(accepts("Song", "Song", "!!!", "!!!, Guest"), true);
  assert.equal(accepts("Song", "Song", "!!! feat. Guest", "!!!"), true);
});
