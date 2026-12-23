import { en, type Messages } from "./en";
import { ptBR } from "./pt-BR";
import type { Locale } from "./locales";

const MESSAGES: Record<Locale, Messages> = {
  en,
  "pt-BR": ptBR,
};

export const messagesFor = (locale: Locale): Messages => MESSAGES[locale] ?? en;
