// A fake Mornye and Aurral settings behind a stubbed fetch. Cancel is cooperative
// like the real adapter: it returns the job unchanged, and the job reads as
// cancelled on a later read. Tests drive progress with finish().
import fs from "node:fs";
import path from "node:path";

const WORKING = ["queued", "running", "paused", "retrying"];

export function fakeWorld(t) {
  const world = {
    down: false,
    hang: false,
    cancelIgnored: false,
    profile: null,
    searchTracks: [],
    albums: [],
    submits: [],
    cancels: [],
    queries: [],
    jobs: new Map(),
    outputs: new Map(),
    nextId: 1,
    public(job) {
      return { id: job.id, status: job.status, created_at: job.created_at, error: job.error, payload: job.payload };
    },
    current(job) {
      if (job.cancelRequested && WORKING.includes(job.status) && !world.cancelIgnored) job.status = "cancelled";
      return job;
    },
    addJob({ url, outputDir, status = "queued", createdAt = Date.now() / 1000 }) {
      const id = `job-${world.nextId++}`;
      const job = { id, status, created_at: createdAt, error: null, payload: { url, items_detail: [] } };
      world.jobs.set(id, job);
      world.outputs.set(id, outputDir);
      return id;
    },
    remove(id) {
      world.jobs.delete(id);
    },
    finish(id, { status = "done", error = null, files = [] } = {}) {
      const job = world.jobs.get(id);
      job.status = status;
      job.error = error;
      for (const [relative, content] of files) {
        const full = path.join(world.outputs.get(id), relative);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
    },
  };
  const json = (body, status = 200) => Response.json(body, { status });
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { host, pathname, search } = new URL(String(url));
    const method = init.method ?? "GET";
    if (host === "aurral.test") {
      if (!world.profile) return json({ error: "no profile" }, 500);
      return json({ qualityProfile: world.profile, apiKey: "never-read" });
    }
    if (world.hang) return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError"))));
    if (world.down) throw new TypeError("fetch failed");
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (method === "GET" && pathname === "/api/v1/info") return json({ name: "Mornye", version: "1.0.5", multiuser: false });
    if (method === "GET" && pathname === "/api/v1/extensions") {
      return json({ providers: [{ provider: "tidal-web", installed: true }] });
    }
    if (method === "POST" && pathname === "/api/get_download_services") {
      return json({ result: { services: [{ id: "tidal-web" }] } });
    }
    if (method === "POST" && pathname === "/api/v1/library/scan") return json({ ok: true });
    if (method === "GET" && pathname === "/api/v1/search") {
      world.queries.push(new URLSearchParams(search).get("q"));
      return json({ query: "", tracks: world.searchTracks });
    }
    if (method === "POST" && pathname === "/api/search_provider") return json({ result: { albums: world.albums } });
    if (method === "POST" && pathname === "/api/v1/resolve") {
      return json({ total: 2, tracks: [{ release_date: "2001-03-07" }] });
    }
    if (method === "POST" && pathname === "/api/v1/downloads") {
      world.submits.push(body);
      const id = world.addJob({ url: body.url, outputDir: body.output_dir });
      return json(world.public(world.jobs.get(id)), 202);
    }
    if (method === "GET" && pathname === "/api/v1/downloads") {
      return json({ jobs: [...world.jobs.values()].map((job) => world.public(world.current(job))) });
    }
    const match = /^\/api\/v1\/downloads\/([^/]+)(\/cancel)?$/.exec(pathname);
    if (match) {
      const job = world.jobs.get(match[1]);
      if (!job) return json({ error: "No such job." }, 404);
      if (match[2]) {
        world.cancels.push(job.id);
        if (WORKING.includes(job.status)) job.cancelRequested = true;
        return json(world.public(job));
      }
      if (method === "GET") return json(world.public(world.current(job)));
    }
    return json({ error: "unexpected" }, 404);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return world;
}
