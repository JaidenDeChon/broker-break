// The agent's browser, live in the dashboard (see live.ts). Runs beside the
// browser: in the Playwright MCP server, which loads it for each new tab
// (initPage), and in a browser a person opened (person.ts). It streams the
// newest open tab's screen and takes the person's clicks and keys, through
// Playwright, so it works the same for Chromium and Camoufox (Firefox) and
// the browser needs no DevTools port.
//
// It listens on 127.0.0.1 only, on the port in PD_LIVE_PORT, and answers only
// requests that carry PD_LIVE_TOKEN, which only the registered entry in the
// data folder holds.
//
// GET /watch: newline-separated JSON, one message per line: {type:"frame",
// data, width, height} (a JPEG, base64; width and height are the page's in
// CSS pixels), {type:"page", url, title}. Ends when the browser closes.
// POST /input: one LiveInput (live.ts), x and y as fractions of the picture.
"use strict";
const http = require("node:http");

const KEYS = new Set(["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
/** The picture's largest size; the screen is 1366×768. */
const FRAME = { width: 1280, height: 720 };

/** One bridge per process: the MCP server's browser, or the person's. */
let bridge = null;

function start(port, token) {
  const b = { pages: [], current: null, casting: null, clients: new Set(), frame: null, page: null, server: null };
  const send = (msg) => {
    const line = `${JSON.stringify(msg)}\n`;
    for (const res of b.clients) res.write(line);
  };
  b.send = send;
  b.server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "GET" && req.url === "/watch") {
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      b.clients.add(res);
      if (b.page) res.write(`${JSON.stringify(b.page)}\n`);
      if (b.frame) res.write(`${JSON.stringify(b.frame)}\n`);
      req.on("close", () => b.clients.delete(res));
      return;
    }
    if (req.method === "POST" && req.url === "/input") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => {
        body += c;
        if (body.length > 10_000) req.destroy();
      });
      req.on("end", () => {
        let input;
        try {
          input = JSON.parse(body);
        } catch {
          res.writeHead(400).end();
          return;
        }
        apply(b, input).then(
          () => res.writeHead(204).end(),
          () => res.writeHead(409).end(),
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  b.server.listen(port, "127.0.0.1");
  // Nothing here keeps the browser's process alive.
  b.server.unref();
  return b;
}

function close(b) {
  for (const res of b.clients) res.end();
  b.clients.clear();
  b.server.close();
  if (bridge === b) bridge = null;
}

/** Tells the watchers which page the shown tab is on. */
function tell(b, page) {
  if (b.current !== page) return;
  b.page = { type: "page", url: page.url(), title: "" };
  b.send(b.page);
  page.title().then(
    (title) => {
      if (b.current !== page || !title) return;
      b.page = { type: "page", url: page.url(), title };
      b.send(b.page);
    },
    () => {},
  );
}

/** Streams the newest open tab: the one the agent or person opened last. */
async function follow(b) {
  const page = b.pages[b.pages.length - 1] ?? null;
  if (page === b.current) return;
  const was = b.current;
  b.current = page;
  b.frame = null;
  if (was && !was.isClosed()) await was.screencast.stop().catch(() => {});
  if (!page || b.current !== page) return;
  tell(b, page);
  await page.screencast
    .start({
      size: FRAME,
      quality: 70,
      onFrame: (f) => {
        if (b.current !== page) return;
        b.frame = { type: "frame", data: f.data.toString("base64"), width: f.viewportWidth, height: f.viewportHeight };
        b.send(b.frame);
      },
    })
    .catch(() => {});
}

const clamp = (v) => Math.min(Math.max(Number(v) || 0, 0), 1);

async function apply(b, i) {
  const page = b.current;
  if (!page || page.isClosed() || typeof i !== "object" || i === null) throw new Error("No page.");
  const size = { width: b.frame?.width ?? 0, height: b.frame?.height ?? 0 };
  const at = () => [Math.round(clamp(i.x) * size.width), Math.round(clamp(i.y) * size.height)];
  if (i.type === "click") await page.mouse.click(...at());
  else if (i.type === "wheel") {
    await page.mouse.move(...at());
    await page.mouse.wheel(0, Math.max(-5000, Math.min(5000, Number(i.deltaY) || 0)));
  } else if (i.type === "text" && typeof i.text === "string") await page.keyboard.insertText(i.text.slice(0, 1000));
  else if (i.type === "key" && KEYS.has(i.key)) await page.keyboard.press(i.key);
  else throw new Error("Unknown input.");
}

/** Adds a tab to the live view; starts the bridge with the first one. */
function attach(page, opts) {
  if (!bridge) {
    bridge = start(opts.port, opts.token);
    const b = bridge;
    page.context().on("close", () => close(b));
  }
  const b = bridge;
  b.pages.push(page);
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) tell(b, page);
  });
  page.on("close", () => {
    b.pages = b.pages.filter((p) => p !== page);
    void follow(b);
  });
  void follow(b);
}

module.exports = { attach };

// The MCP server's initPage: every tab the agent opens.
module.exports.default = async ({ page }) => {
  const port = Number(process.env.PD_LIVE_PORT);
  const token = process.env.PD_LIVE_TOKEN;
  if (port && token) attach(page, { port, token });
};
