import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  create,
  apply,
  project,
  MatchError,
  CODE,
  LIFETIME,
} from "./lib/match.mjs";

const files = new Map([
  ["/", ["public/index.html", "text/html"]],
  ["/index.html", ["public/index.html", "text/html"]],
  ["/game.js", ["public/game.js", "text/javascript"]],
  ["/game.css", ["docs/game.css", "text/css"]],
  ["/solo.html", ["docs/solo.html", "text/html"]],
  ["/favicon.svg", ["docs/favicon.svg", "image/svg+xml"]],
  ["/orbit.svg", ["docs/orbit.svg", "image/svg+xml"]],
]);

const watchers = new Map(); // room code -> Set of open event streams
function notify(code) {
  for (const res of watchers.get(code) ?? []) res.write("data: 1\n\n");
}

async function parseBody(request) {
  if (!request.headers["content-type"]?.startsWith("application/json"))
    throw new MatchError(415, "Send JSON.");
  let raw = "";
  request.setEncoding("utf8");
  for await (const part of request) {
    raw += part;
    if (raw.length > 2048) throw new MatchError(413, "Game action too large.");
  }
  try {
    const data = JSON.parse(raw);
    if (data && !Array.isArray(data) && typeof data === "object") return data;
  } catch {}
  throw new MatchError(400, "Invalid game action.");
}

function play(db, code, key, body) {
  const now = Date.now();
  if (!CODE.test(code) || typeof code !== "string")
    throw new MatchError(400, "Enter the eight-character room code.");
  const isRead = body === null;
  if (!isRead) db.exec("BEGIN IMMEDIATE");
  try {
    if (body?.action === "create") {
      const room = create(key, body);
      db.prepare("DELETE FROM matches WHERE expires <= ?").run(now);
      db.prepare(
        "INSERT OR IGNORE INTO matches(code, expires, data) VALUES(?,?,?)",
      ).run(code, now + LIFETIME, JSON.stringify(room));
    }
    const row = db
      .prepare("SELECT data,expires FROM matches WHERE code=? AND expires>?")
      .get(code, now);
    if (!row)
      throw new MatchError(
        404,
        "Room expired or not found. Check the code with your host.",
      );
    const room = JSON.parse(row.data);
    if (body?.action === "create" && room.host !== key)
      throw new MatchError(409, "That room code is busy. Try creating again.");
    if (
      body &&
      body.action !== "create" &&
      apply(room, key, body.action, body, now)
    ) {
      db.prepare("UPDATE matches SET data=? WHERE code=?").run(
        JSON.stringify(room),
        code,
      );
    }
    const result =
      body?.action === "leave"
        ? { left: true }
        : project(room, key, code, row.expires, now);
    if (!isRead) db.exec("COMMIT");
    return result;
  } catch (error) {
    if (!isRead) db.exec("ROLLBACK");
    throw error;
  }
}

export function makeServer(database) {
  const db = new DatabaseSync(database);
  db.exec(
    "PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS matches(code TEXT PRIMARY KEY, expires INTEGER NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS expiry ON matches(expires);",
  );
  const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");
    const json = (code, data) => {
      response.writeHead(code, {
        "Content-Type": "application/json; charset=utf-8",
      });
      response.end(JSON.stringify(data));
    };
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname === "/healthz") return json(200, { ok: true });
      if (url.pathname === "/api/events") {
        const code = url.searchParams.get("code") || "";
        if (!CODE.test(code)) throw new MatchError(400, "Invalid room code.");
        response.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        response.write("retry: 3000\n\n");
        const set = watchers.get(code) ?? new Set();
        watchers.set(code, set);
        set.add(response);
        const beat = setInterval(() => response.write(": keep-alive\n\n"), 25000);
        response.on("close", () => {
          clearInterval(beat);
          set.delete(response);
          if (!set.size) watchers.delete(code);
        });
        return;
      }
      if (url.pathname === "/api/match") {
        if (!["GET", "POST"].includes(request.method))
          throw new MatchError(405, "Unsupported method.");
        const match = /^Bearer ([a-f0-9]{64})$/.exec(
          request.headers.authorization || "",
        );
        if (!match) throw new MatchError(401, "Reopen the game.");
        const key = createHash("sha256").update(match[1]).digest("hex");
        const body =
          request.method === "POST" ? await parseBody(request) : null;
        const code = body ? body.code : url.searchParams.get("code");
        const result = play(db, code, key, body);
        if (body) notify(code); // pings carry no data; clients re-fetch with their own key
        return json(200, result);
      }
      const asset = files.get(url.pathname);
      if (!asset || !["GET", "HEAD"].includes(request.method))
        return json(404, { error: "Page not found." });
      const bytes = await readFile(new URL(asset[0], import.meta.url));
      response.writeHead(200, { "Content-Type": asset[1] + "; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : bytes);
    } catch (error) {
      if (error instanceof MatchError)
        return json(error.status, { error: error.message });
      console.error(error.message);
      json(500, {
        error: "The server could not finish that action. Please retry.",
      });
    }
  });
  server.on("close", () => {
    for (const set of watchers.values()) for (const res of set) res.end();
    db.close();
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // DATA_DIR lets a cloud host point the database at a persistent disk.
  const dataDir = process.env.DATA_DIR
    ? resolve(process.env.DATA_DIR)
    : fileURLToPath(new URL("./data/", import.meta.url));
  mkdirSync(dataDir, { recursive: true });
  const server = makeServer(resolve(dataDir, "matches.sqlite"));
  const port = Number(process.env.PORT || 8080);
  // Cloud hosts set PORT and need all interfaces; local runs stay on loopback.
  const host = process.env.HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
  server.on("error", (err) => {
    console.error(
      err.code === "EADDRINUSE"
        ? 'Port in use. Set $env:PORT = "8090" in PowerShell, then run node server.mjs again.'
        : err.message,
    );
    process.exitCode = 1;
  });
  server.listen(port, host, () =>
    console.log(
      "MindVault+ is running at http://" +
        host +
        ":" +
        server.address().port +
        "/",
    ),
  );
  // Optional: stop free hosts from sleeping by pinging our own public address.
  const publicUrl = process.env.RENDER_EXTERNAL_URL;
  if (process.env.KEEP_AWAKE === "1" && publicUrl)
    setInterval(() => fetch(publicUrl + "/healthz").catch(() => {}), 10 * 60 * 1000).unref();
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
