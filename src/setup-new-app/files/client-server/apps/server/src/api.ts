import type { StatusResponse } from "@repo/shared";

// Shared by the Bun server and, in apps that deploy to Cloudflare, the Worker, so it must not touch Bun or Node APIs.
export function handleApi(request: Request): Response {
  const url = new URL(request.url);
  if (url.pathname === "/api/status") {
    return Response.json({ ok: true, now: new Date().toISOString() } satisfies StatusResponse);
  }
  return Response.json({ ok: false, error: "Not found" }, { status: 404 });
}
