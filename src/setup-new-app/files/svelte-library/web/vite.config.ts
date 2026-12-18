import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";
import env from "./env.ts";

export default defineConfig({
  plugins: [sveltekit({ adapter: adapter() })],
  server: {
    allowedHosts: env.WEB_HOST ? [env.WEB_HOST] : undefined,
    port: env.WEB_PORT,
    strictPort: true,
  },
});
