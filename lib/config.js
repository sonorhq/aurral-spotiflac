const DEFAULT_URL = "http://spotiflac:8000";

export function config(input) {
  const settings = input.settings ?? {};
  return {
    url: String(settings.url || DEFAULT_URL).trim(),
    token: String(settings.token ?? ""),
    downloadFolder: String(settings.downloadFolder ?? "").trim(),
    quality: settings.quality || "auto",
    services: String(settings.services ?? "")
      .split(",")
      .map((service) => service.trim())
      .filter(Boolean),
    timeoutSeconds: clamp(settings.timeoutSeconds, 60, 3600, 600),
    maxConcurrent: clamp(settings.maxConcurrent, 1, 4, 2),
  };
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  if (value === undefined || value === "" || !Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}
