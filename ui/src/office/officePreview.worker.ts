import { prepareOffice } from "./officeArchive.js";
import type { OfficeWorkerRequest, OfficeWorkerResult } from "./officePreviewProtocol.js";

// Production's preparation worker, Open XML only (its ODS/EPUB/notebook paths are not ported).
function reply(result: OfficeWorkerResult) {
  self.postMessage(result, { transfer: "bytes" in result ? [result.bytes] : [] });
}
self.addEventListener("message", (event: MessageEvent<OfficeWorkerRequest>) => {
  const input = event.data;
  void prepareOffice(input.bytes, input.kind)
    .then((prepared) => reply({ type: input.kind, ...prepared }))
    .catch((cause: unknown) =>
      reply({ type: "error", message: cause instanceof Error ? cause.message : "Could not parse this file." }),
    );
});
