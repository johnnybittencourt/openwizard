import type { Key } from '../../../shared/i18n/index.js'

/** The Open XML kinds the preview opens. */
export type OfficePreviewKind = "docx" | "xlsx" | "pptx";

export const OFFICE_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
export const OFFICE_PREVIEW_MAX_ROWS = 250_000;
export const OFFICE_PREVIEW_MAX_COLUMNS = 1024;

/** What a workbook's views ask of the preview that its engine does not read. */
export type WorkbookView = {
  /** The sheets, by index in workbook order, whose view hides gridlines. */
  readonly hiddenGridlines: readonly number[];
  /** The theme's heading and body fonts, which chart text names as `+mj-lt` and `+mn-lt`. */
  readonly themeFonts: { readonly major: string; readonly minor: string };
};

export type OfficeWorkerRequest = {
  readonly type: "open";
  readonly kind: OfficePreviewKind;
  readonly bytes: ArrayBuffer;
};

export type OfficeWorkerResult =
  | { readonly type: "error"; readonly message: string }
  | {
      readonly type: OfficePreviewKind;
      readonly bytes: ArrayBuffer;
      readonly truncated: boolean;
      /** For a workbook; undefined for other files. */
      readonly view: WorkbookView | undefined;
    };

/** The workers explain a refusal in English; the person reads its kind in their own language. */
export function officeErrorKey(message: string): Key {
  if (/50 MB/.test(message)) return "preview.office.err.size";
  if (/took too long/.test(message)) return "preview.office.err.slow";
  if (/could not be loaded|is unavailable/.test(message)) return "preview.office.err.load";
  if (/no visible sheets|no worksheet data|produced no pages/.test(message)) return "preview.office.err.empty";
  if (/limit|exceed|excessive|too (many|much|large|long)|more than|unsupported/i.test(message)) return "preview.office.err.limit";
  if (/damaged|not a (valid|readable)|no readable body|invalid|inconsistent|missing worksheet|duplicate/.test(message)) return "preview.office.err.damaged";
  return "preview.office.err.other";
}
