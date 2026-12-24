// Replaces the global fetch with a handler for one test; restored afterwards.
export function stubFetch(t, handler) {
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    return handler(String(url), init);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return seen;
}
