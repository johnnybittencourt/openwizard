// Production's OpenXmlOfficeViewer: fetches the file, bounds it in a worker, then hands it to the engine viewer.
import { lazy, Suspense, useEffect, useInsertionEffect, useRef, useState } from "react";
import "./office.css";
import type { Key } from "../../../shared/i18n/index.js";
import { useT } from "../i18n.js";
import {
  FileSurfaceLoading,
  FileSurfaceNotice,
  FILE_SURFACE_SUBHEADER_CLASS,
} from "./chrome.js";
import {
  OFFICE_PREVIEW_MAX_BYTES,
  officeErrorKey,
  type OfficePreviewKind,
  type OfficeWorkerResult,
} from "./officePreviewProtocol.js";

function useStableCallback<Args extends ReadonlyArray<unknown>, Result>(fn: (...args: Args) => Result) {
  const latest = useRef(fn);
  useInsertionEffect(() => {
    latest.current = fn;
  });
  const [stable] = useState(() => (...args: Args) => latest.current(...args));
  return stable;
}
const WordDocument = lazy(() => import("./WordDocument.js"));
const Spreadsheet = lazy(() => import("./Spreadsheet.js"));
const Presentation = lazy(() => import("./Presentation.js"));
const DETAILS_KEY = {
  docx: ["preview.office.pages", "preview.office.pagesMore"],
  pptx: ["preview.office.slides", "preview.office.slides"],
  xlsx: ["preview.office.sheets", "preview.office.sheets"],
} as const;
async function readOfficeFile(src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal });
  if (!response.ok) throw new Error("The file could not be loaded. Close it and try again.");
  if (Number(response.headers.get("content-length")) > OFFICE_PREVIEW_MAX_BYTES)
    throw new Error("Preview limited to files under 50 MB.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The file is unavailable.");
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > OFFICE_PREVIEW_MAX_BYTES) throw new Error("Preview limited to files under 50 MB.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(chunks).arrayBuffer();
}

export default function OfficeViewer(props: {
  readonly src: string;
  readonly name: string;
  readonly kind: Extract<OfficePreviewKind, "docx" | "xlsx" | "pptx">;
  readonly sizeBytes?: number;
}) {
  const t = useT();
  const [error, setError] = useState<Key | null>(null);
  const [prepared, setPrepared] = useState<Extract<OfficeWorkerResult, { bytes: ArrayBuffer }>>();
  const [details, setDetails] = useState<{ count: number; more?: boolean } | null>(null);
  const showDetails = useStableCallback((count: number, more?: boolean) => setDetails({ count, more }));
  const fail = useStableCallback((cause: unknown) =>
    setError(officeErrorKey(cause instanceof Error ? cause.message : "")),
  );
  // Own the Open XML fetch, preparation worker, and timeout for this source and release them on cleanup.
  useEffect(() => {
    if ((props.sizeBytes ?? 0) > OFFICE_PREVIEW_MAX_BYTES) {
      // Metadata bounds are checked before fetching or starting an engine.
      // oxlint-disable-next-line react/set-state-in-effect
      setError("preview.office.err.size");
      return;
    }
    const controller = new AbortController();
    const worker = new Worker(new URL("./officePreview.worker.ts", import.meta.url), {
      type: "module",
    });
    const failure = (cause: unknown) => {
      if (!controller.signal.aborted) fail(cause);
      controller.abort();
      worker.terminate();
    };
    const timer = setTimeout(
      () => failure(new Error("This document took too long to preview. Open it in another app.")),
      30000,
    );
    worker.addEventListener("error", () => failure(new Error("Could not load the Office viewer.")));
    worker.addEventListener("messageerror", () =>
      failure(new Error("Could not read the Office viewer response.")),
    );
    worker.addEventListener("message", (event: MessageEvent<OfficeWorkerResult>) => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      if (event.data.type === "error") failure(new Error(event.data.message));
      else if ("bytes" in event.data) {
        setPrepared(event.data);
        worker.terminate();
      }
    });
    void readOfficeFile(props.src, controller.signal)
      .then((bytes) => {
        if (!controller.signal.aborted)
          worker.postMessage({ type: "open", kind: props.kind, bytes }, [bytes]);
      })
      .catch(failure);
    return () => {
      controller.abort();
      worker.terminate();
      clearTimeout(timer);
    };
  }, [props.src, props.kind, props.sizeBytes, fail]);
  if (error)
    return (
      <div
        role="alert"
        className="ox items-center justify-center gap-1 px-6 text-center"
        data-testid="fp-office-error"
      >
        <p className="text-sm font-medium">{t("preview.office.none")}</p>
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
          {t(error)} {t("preview.office.saveIt")}
        </p>
      </div>
    );
  if (!prepared) return <div className="ox"><FileSurfaceLoading /></div>;
  const Viewer = props.kind === "docx" ? WordDocument : Presentation;
  return (
    <div className="ox" data-testid="fp-office" data-kind={props.kind}>
      {details ? (
        <div className={FILE_SURFACE_SUBHEADER_CLASS}>
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {t(DETAILS_KEY[props.kind][details.more ? 1 : 0], { n: details.count })}
            {props.kind !== "xlsx" ? ` · ${t("preview.office.fit")}` : ""}
          </span>
        </div>
      ) : null}
      {prepared.truncated ? (
        <FileSurfaceNotice>
          {t("preview.office.limited")}
        </FileSurfaceNotice>
      ) : null}
      <Suspense fallback={<FileSurfaceLoading />}>
        {prepared.view ? (
          <Spreadsheet
            bytes={prepared.bytes}
            view={prepared.view}
            onDetails={showDetails}
            onError={fail}
          />
        ) : (
          <Viewer bytes={prepared.bytes} onDetails={showDetails} onError={fail} />
        )}
      </Suspense>
    </div>
  );
}
