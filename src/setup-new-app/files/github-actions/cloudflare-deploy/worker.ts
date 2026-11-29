import { handleApi } from "./api";

// wrangler.jsonc sends only /api/* here; Cloudflare serves the UI build from static assets.
export default {
  fetch(request: Request): Response {
    return handleApi(request);
  },
};
