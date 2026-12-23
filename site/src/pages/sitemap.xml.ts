import type { APIRoute } from "astro";

import { DEFAULT_LOCALE, LOCALES, LOCALIZED_PATHS, type LocalizedPath, localizedHref } from "../i18n/locales";
import { absoluteUrl } from "../lib/seo";

const alternates = (path: LocalizedPath) =>
  [...LOCALES.map((l) => ({ lang: l.code as string, code: l.code })), { lang: "x-default", code: DEFAULT_LOCALE }]
    .map((l) => `    <xhtml:link rel="alternate" hreflang="${l.lang}" href="${absoluteUrl(localizedHref(l.code, path))}"/>`)
    .join("\n");

export const GET: APIRoute = () => {
  const urls = LOCALIZED_PATHS.flatMap((path) =>
    LOCALES.map((l) => `  <url>\n    <loc>${absoluteUrl(localizedHref(l.code, path))}</loc>\n${alternates(path)}\n  </url>`),
  );
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urls.join("\n")}
</urlset>
`;
  return new Response(body, { headers: { "Content-Type": "application/xml; charset=utf-8" } });
};
