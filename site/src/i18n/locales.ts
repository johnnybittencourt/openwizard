export const LOCALES = [
  { code: "en", path: "", name: "English", short: "EN" },
  { code: "pt-BR", path: "pt-BR", name: "Português (Brasil)", short: "PT" },
] as const;

export type Locale = (typeof LOCALES)[number]["code"];

export const DEFAULT_LOCALE: Locale = "en";

export const LOCALIZED_PATHS = ["/", "/download", "/help", "/privacy-policy", "/terms-of-service", "/security-policy"] as const;

export type LocalizedPath = (typeof LOCALIZED_PATHS)[number];

export const localeInfo = (locale: Locale) =>
  LOCALES.find((entry) => entry.code === locale) ?? LOCALES[0];

export const localizedHref = (locale: Locale, path: LocalizedPath): string => {
  const prefix = localeInfo(locale).path;
  if (!prefix) return path;
  return path === "/" ? `/${prefix}` : `/${prefix}${path}`;
};

export const localeStaticPaths = () =>
  LOCALES.map((entry) => ({
    params: { locale: entry.path || undefined },
    props: { locale: entry.code as Locale },
  }));
