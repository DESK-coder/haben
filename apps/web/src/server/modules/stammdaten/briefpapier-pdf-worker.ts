/* Ein Auftrag je Prozess: pdf-lib liest fremde PDFs außerhalb des App-Prozesses. */
import { pruefeBriefpapierPdf } from "@haben/dokumente";
import type { BriefpapierPruefung } from "@haben/dokumente";

process.once("message", async (message: { bytes: string }) => {
  const result = await pruefeBriefpapierPdf(Buffer.from(message.bytes, "base64")).catch(
    () =>
      ({
        geeignet: false,
        gruende: ["Die PDF-Prüfung wurde abgebrochen."],
      }) satisfies BriefpapierPruefung,
  );
  await new Promise<void>((resolve) => process.send?.(result, undefined, {}, () => resolve()));
  process.disconnect?.();
  process.exit(0);
});
