import { fileInUse, lockFileRemoval } from "./db/file-in-use.ts";
import { db } from "./db/index.ts";
import { removeFile } from "./storage.ts";

/** Nach dem Commit erneut prüfen, ob inzwischen ein Upload oder ein erzeugtes Dokument die Datei nutzt. */
export async function removeFiles(hashes: string[]): Promise<void> {
  for (const sha256 of hashes) {
    await db.transaction(
      async (tx) => {
        await lockFileRemoval(tx, sha256);
        if (!(await fileInUse(tx, sha256))) await removeFile(sha256);
      },
      { isolationLevel: "read committed" },
    );
  }
}
