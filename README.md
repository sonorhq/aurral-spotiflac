# Spotiflac for Aurral

An Aurral download-source plugin. It asks a Mornye server (the SpotiFLAC web service) for a lossless track or album, waits until it is done, and hands the files to Aurral.

Mornye serves lossless only: FLAC, never lossy formats.

## Requirements

- Aurral 3.5.x, or a later version that accepts plugin API 1.
- A reachable Mornye server, with at least one installed provider. It needs no streaming account of its own.
- A folder that is mounted at the same absolute path in Aurral and in Mornye. Mornye writes there and Aurral reads from it.
- Node.js 24 or newer for the tests. The plugin itself has no dependencies.

## Install

Copy the folder into Aurral's plugin folder:

```sh
mkdir -p config/plugins/spotiflac
cp -r manifest.json index.js package.json lib README.md LICENSE config/plugins/spotiflac/
```

Or, in Aurral, open Settings > Plugins and install from `https://github.com/sonorhq/aurral-spotiflac`.

Then open the plugin, fill in its settings, press Test, and turn it on. In Settings > Downloads > Download sources, drag it where you want it.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Mornye URL | `http://spotiflac:8000` | Required. Inside Docker, use the service name. |
| Web token | empty | Only if Mornye runs with `MORNYE_WEB_TOKEN`. Stored as a password. |
| Download folder | none | Required. An absolute path, the same inside Aurral and Mornye. Must not be inside Aurral's library folder. |
| Quality | Follow the Aurral quality profile | Or fix it to FLAC standard or FLAC hi-res. |
| Services | empty | Optional comma-separated Mornye extension ids, tried in order. |
| Timeout per track | 600 s | 60 to 3600. An album gets this times its track count. |
| Parallel downloads | 2 | 1 to 4. How many jobs the plugin keeps running in Mornye. |

Following the quality profile needs Aurral's admin access, which the plugin requests in its manifest. Without it, the plugin asks for FLAC standard.

## Compose example

A generic service next to Aurral. Replace the placeholder names, paths and image with your own. Mornye is not published on any port; Aurral reaches it by service name on the same network.

```yaml
services:
  spotiflac:
    image: <your-mornye-image>
    pull_policy: never
    container_name: spotiflac-aurral
    restart: unless-stopped
    command: ["--web", "--host", "0.0.0.0", "--port", "8000"]
    user: "1000:1000"
    environment:
      MORNYE_REGISTRIES: ${SPOTIFLAC_REGISTRIES:?set in .env}
      MORNYE_WEB_TOKEN: ${SPOTIFLAC_WEB_TOKEN:?set in .env}
      MORNYE_DOWNLOAD_DIR: /data/downloads/aurral-spotiflac
      MORNYE_DATA_DIR: /home/mornye/.mornye
      MORNYE_PROGRESS_BARS: "0"
    volumes:
      - /path/to/downloads/aurral-spotiflac:/data/downloads/aurral-spotiflac
      - ./spotiflac-data:/home/mornye/.mornye
    networks:
      - aurral
```

`MORNYE_REGISTRIES` points Mornye at the extension registry it installs providers from. Without it a fresh Mornye has no providers, and Test fails.

Mount the same download folder into the Aurral service at the same path, and use that path as the plugin's download folder. The plugin's Mornye URL is then `http://spotiflac:8000`, with `spotiflac` replaced by your service name.

Both host folders (the download folder and Mornye's data folder) must exist before the first start, and belong to the user the container runs as. The plugin creates only its own `sf-*` job folders inside the download folder. If the download folder is missing, a download fails at once with a message naming the folder, rather than producing empty results.

## How it works

The plugin does not block while Mornye downloads. Each download is a small state file in Aurral's plugin data folder, moved through these phases: waiting, submitting, running, moving, handed over. Aurral polls the plugin every 15 seconds, and state survives a restart of either process.

- A download waits for a free Mornye slot. Only downloads polled in the last two minutes count against the parallel limit, so a download abandoned while the plugin was off doesn't block new ones. A download that has waited over an hour still takes a free slot; if none is free, it fails, so Aurral falls back to the next source.
- The timeout starts when the job is submitted. An album's timeout scales with its track count.
- A call to Mornye times out after 10 seconds, a search after 20. An album search skips the album details if it has already taken 25 seconds.
- Test asks Mornye its questions at once, to fit the 30 seconds Aurral allows it.
- Finished files move in the background, so a slow copy holds up no other download. A move that fails is reported on a later status call.
- A single track is handed over only when Mornye reports it done. Anything else fails it.
- An album hands over whatever audio arrived once Mornye reports the job as done, failed or cancelled. For a failed or cancelled album, the file list must be the same on two polls first, because Mornye's cancel is cooperative and files may still change.
- A timed-out job is cancelled. A track then fails, and so does an album with no audio yet. An album with audio waits for Mornye to confirm the cancel; after two minutes without it, the download fails rather than hand over files that may still change.
- A download nobody has polled for 48 hours is expired: its Mornye job is cancelled and its folder and state removed. Aurral polls for up to 24 hours, so a restart or an outage does not lose downloads. Expiry happens while other downloads are being polled, and skips any that is busy.
- Only folders the plugin created (`sf-` plus 32 hex digits, directly under the download folder) are ever deleted. Folders with no state file that are older than two days are removed too.

## When a download fails

A failure is reported to Aurral as an error. Aurral then tries its next candidate or the next download source, so a missing track or a Mornye error does not stop the queue. Mornye being briefly unreachable does not fail a download: the plugin keeps waiting, and fails it only after eight checks in a row. A download that has waited over an hour and finds no free slot also fails, so the queue moves on.

## Tests

```sh
pnpm test
```

The tests use `node --test`, a stubbed `fetch` (the fake Mornye lives in `fixtures/`) and temporary folders. They need no running Mornye or Aurral.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).
