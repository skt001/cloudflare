import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// cf builds Workers projects with Vite. Files in public/ are copied to
// the build output and served as static assets.
export default defineConfig({
	plugins: [cloudflare()],
});
