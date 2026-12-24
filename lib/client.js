// Mornye's web token travels as a cookie; errors built here never echo it or the Aurral key.
// Aurral stops the plugin after 60 s of one call, taking every other download with it.
const TIMEOUT_MS = 10_000;
// Searching asks remote providers and is slower than the rest.
const SEARCH_TIMEOUT_MS = 20_000;
const COOKIE = "mornye_web_token";

export class MornyeError extends Error {
  constructor(message, { status = null, transient = false } = {}) {
    super(message);
    this.status = status;
    this.transient = transient;
  }
}

export function createMornye({ url, token }) {
  const base = mornyeBase(url);
  const headers = { Accept: "application/json" };
  if (token) headers.Cookie = `${COOKIE}=${token}`;

  const request = async (method, route, body, timeoutMs = TIMEOUT_MS) => {
    const init = {
      method,
      headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    };
    let response;
    try {
      response = await globalThis.fetch(`${base}${route}`, init);
    } catch {
      throw new MornyeError("Mornye is unreachable", { transient: true });
    }
    if (!response.ok) throw await httpError(response);
    try {
      return await response.json();
    } catch {
      throw new MornyeError("Mornye answered with something unreadable", { transient: true });
    }
  };

  return {
    info: () => request("GET", "/api/v1/info"),
    search: (query, limit) =>
      request(
        "GET",
        `/api/v1/search?${new URLSearchParams({ q: query, limit: String(limit) })}`,
        undefined,
        SEARCH_TIMEOUT_MS,
      ).then((answer) => answer?.tracks ?? []),
    searchAlbums: (query, limit) =>
      request("POST", "/api/search_provider", [query, limit], SEARCH_TIMEOUT_MS).then(
        (answer) => answer?.result?.albums ?? [],
      ),
    resolve: (url) => request("POST", "/api/v1/resolve", { url }),
    extensions: () => request("GET", "/api/v1/extensions"),
    services: () =>
      request("POST", "/api/get_download_services", {}).then((answer) => answer?.result?.services ?? []),
    submit: ({ url, quality, services, outputDir }) =>
      request("POST", "/api/v1/downloads", { url, quality, services, output_dir: outputDir }),
    jobs: () => request("GET", "/api/v1/downloads").then((answer) => answer?.jobs ?? []),
    job: (id) => request("GET", `/api/v1/downloads/${encodeURIComponent(id)}`),
    cancel: (id) => request("POST", `/api/v1/downloads/${encodeURIComponent(id)}/cancel`),
    scan: (folder) => request("POST", "/api/v1/library/scan", { path: folder, recursive: false }),
  };
}

// Reads only the quality profile from Aurral's settings; the rest of that answer holds secrets.
export async function readAurralQualityProfile(api) {
  const response = await globalThis
    .fetch(`${api.url}/settings`, {
      headers: { Accept: "application/json", "x-api-key": api.key },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    .catch(() => {
      throw new Error("Aurral is unreachable");
    });
  if (!response.ok) throw new Error(`Aurral answered ${response.status} to the settings request`);
  const profile = (await response.json())?.qualityProfile;
  if (!Array.isArray(profile?.order) || !Array.isArray(profile?.enabled)) {
    throw new Error("Aurral settings have no quality profile");
  }
  return { order: profile.order, enabled: profile.enabled, cutoff: profile.cutoff ?? null };
}

function mornyeBase(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Spotiflac URL must start with http:// or https://");
  }
  return parsed.href.replace(/\/+$/, "");
}

async function httpError(response) {
  const transient = response.status >= 500;
  if (response.status === 401) return new MornyeError("Mornye rejected the token", { status: 401 });
  if (response.status === 404) return new MornyeError("Mornye has no such download", { status: 404 });
  const detail = await response
    .json()
    .then((body) => body?.error || body?.detail)
    .catch(() => null);
  const suffix = typeof detail === "string" && detail ? `: ${detail.slice(0, 200)}` : "";
  return new MornyeError(`Mornye answered ${response.status}${suffix}`, { status: response.status, transient });
}
