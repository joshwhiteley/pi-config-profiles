import { chmod, mkdir, open, rename as renameFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

export interface AtomicWriteOptions {
  mode?: number;
  fsync?: boolean;
  rename?: (from: string, to: string) => Promise<void>;
}

const privateFileMode = 0o600;

export async function atomicWriteFile(
  targetPath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const targetDirectory = dirname(targetPath);
  const mode = options.mode ?? privateFileMode;
  const temporaryPath = join(
    targetDirectory,
    `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`,
  );

  await mkdir(targetDirectory, { recursive: true });

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let renamed = false;
  let primaryError: unknown;

  try {
    handle = await open(temporaryPath, "wx", mode);
    await handle.writeFile(content);
    if (options.fsync === true) {
      await handle.sync();
    }
    await handle.close();
    handle = undefined;

    if (process.platform !== "win32") {
      await chmod(temporaryPath, mode);
    }
    await (options.rename ?? renameFile)(temporaryPath, targetPath);
    renamed = true;
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    let cleanupError: unknown;

    if (handle !== undefined) {
      try {
        await handle.close();
      } catch (error) {
        cleanupError = error;
      }
    }

    if (!renamed) {
      try {
        await rm(temporaryPath, { force: true });
      } catch (error) {
        cleanupError ??= error;
      }
    }

    if (primaryError === undefined && cleanupError !== undefined) {
      throw cleanupError;
    }
  }
}
