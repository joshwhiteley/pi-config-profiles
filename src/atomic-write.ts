import { chmod, mkdir, open, rename as renameFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

export interface AtomicWriteOptions {
  mode?: number;
  fsync?: boolean;
  rename?: (from: string, to: string) => Promise<void>;
  temporaryPath?: (targetPath: string) => string;
}

const privateFileMode = 0o600;

export async function atomicWriteFile(
  targetPath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const targetDirectory = dirname(targetPath);
  const mode = options.mode ?? privateFileMode;
  const temporaryPath =
    options.temporaryPath?.(targetPath) ??
    join(
      targetDirectory,
      `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`,
    );
  if (
    resolve(dirname(temporaryPath)) !== resolve(targetDirectory) ||
    resolve(temporaryPath) === resolve(targetPath)
  ) {
    throw new Error("Atomic temporary path must be distinct and in the target directory");
  }

  await mkdir(targetDirectory, { recursive: true });

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let renamed = false;
  let primaryError: unknown;
  let temporaryCreated = false;

  try {
    handle = await open(temporaryPath, "wx", mode);
    temporaryCreated = true;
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

    if (temporaryCreated && !renamed) {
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
