import { createServer as createHttpServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const defaultPublicDirectory = resolve(moduleDirectory, "public");

const ROUTES = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/forgot-password", "forgot-password.html"],
  ["/forgot-password.html", "forgot-password.html"],
  ["/login.js", "login.js"],
  ["/styles.css", "styles.css"],
]);

const CONTENT_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
]);

function parsePort(args = process.argv.slice(2), env = process.env) {
  const flagIndex = args.indexOf("--port");
  const rawValue =
    flagIndex >= 0 && typeof args[flagIndex + 1] === "string"
      ? args[flagIndex + 1]
      : env.PORT;
  const port = Number.parseInt(rawValue ?? "4173", 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${rawValue}. Use a number from 0 to 65535.`);
  }
  return port;
}

export function createDemoServer({ publicDirectory = defaultPublicDirectory } = {}) {
  const directory = resolve(publicDirectory);
  return createHttpServer(async (request, response) => {
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      response.writeHead(405, {
        "Content-Type": "text/plain; charset=utf-8",
        Allow: "GET, HEAD",
      });
      response.end("Method not allowed");
      return;
    }

    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (requestUrl.pathname === "/health") {
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      response.end(`${JSON.stringify({ ok: true })}\n`);
      return;
    }

    const relativeFile = ROUTES.get(requestUrl.pathname);
    if (!relativeFile) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }

    const filePath = join(directory, relativeFile);
    try {
      const body = await readFile(filePath);
      response.writeHead(200, {
        "Content-Type": CONTENT_TYPES.get(extname(relativeFile)) ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      if (method === "HEAD") response.end();
      else response.end(body);
    } catch {
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Could not read the demo file.");
    }
  });
}

export async function startDemoServer({
  port = parsePort(),
  host = "127.0.0.1",
  publicDirectory = defaultPublicDirectory,
} = {}) {
  const server = createDemoServer({ publicDirectory });
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, host, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const baseUrl = `http://${host}:${actualPort}/`;
  return {
    server,
    host,
    port: actualPort,
    baseUrl,
    async close() {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const running = await startDemoServer();
  process.stdout.write(`Demo login app listening at ${running.baseUrl}\n`);
  const stop = async () => {
    await running.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
