import http from "node:http";

export async function startFixtureServer(cases) {
  const byId = new Map(cases.map((c) => [c.id, c]));

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const match = url.pathname.match(/^\/pages\/([A-Za-z0-9_-]+)$/);
    if (!match) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Unknown fixture route");
      return;
    }

    const entry = byId.get(match[1]);
    if (!entry) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Fixture not found");
      return;
    }

    const snap = entry.snapshot;
    res.writeHead(snap.status, {
      "Content-Type": snap.content_type || "text/html; charset=utf-8",
    });
    res.end(snap.html || "");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    urlForCase: (caseId) => `${baseUrl}/pages/${caseId}`,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}
