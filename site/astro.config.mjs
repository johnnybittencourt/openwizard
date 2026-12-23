import { defineConfig } from "astro/config";
import { LOCALES } from "./src/i18n/locales.ts";

export default defineConfig({
  site: "https://openwizard.site",
  trailingSlash: "never",
  build: { format: "file" }, // Cloudflare serves download.html at /download, with no redirect
  i18n: {
    defaultLocale: "en",
    locales: LOCALES.map(({ code, path }) =>
      !path || path === code ? code : { path, codes: [code] },
    ),
    routing: { prefixDefaultLocale: false },
  },
  server: {
    port: Number(process.env.PORT ?? 4173),
  },
});
