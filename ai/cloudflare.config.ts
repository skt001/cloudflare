import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

// cf (Cloudflare CLI) project configuration.
// Worker name is "ai"; the workers.dev subdomain depends on the account.
// Static assets are Vite's publicDir output: the files under public/
// (the single-question test page) are served as assets, everything else reaches the
// Worker. Model names live only in public/.
export default defineConfig({
	worker: {
		name: "ai",
		entrypoint,
		compatibilityDate: "2026-11-01",
		env: {
			AI: bindings.ai(),
		},
	},
});
