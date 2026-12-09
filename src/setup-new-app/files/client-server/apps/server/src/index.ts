import { handleApi } from "./api";
import { config } from "./config";

const webBuildPath = new URL("../../web/build/", import.meta.url);

const server = Bun.serve({
  development: config.environment === "development",
  idleTimeout: 120,
  port: config.port,
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) return handleApi(request);

    return staticFile(url.pathname);
  },
});

async function staticFile(pathname: string) {
  const path = pathname === "/" ? "/index.html" : pathname;
  const file = Bun.file(new URL(`.${path}`, webBuildPath));

  if (await file.exists()) {
    return new Response(file);
  }

  const index = Bun.file(new URL("./index.html", webBuildPath));
  if (await index.exists()) {
    return new Response(index);
  }

  return new Response("UI build not found. Run `bun run build` or use `bun run dev`.", {
    status: 404,
  });
}

console.log(`server listening on http://${server.hostname}:${server.port}`);
