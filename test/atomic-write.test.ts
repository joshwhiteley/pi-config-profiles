import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";

import { atomicWriteFile } from "../src/atomic-write.js";

const privateFileMode = 0o600;

async function temporaryDirectory(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-config-profiles-atomic-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function assertPosixMode(path: string, expected: number): Promise<void> {
  if (process.platform === "win32") return;

  assert.equal(
    (await stat(path)).mode & 0o777,
    expected,
    `${path} must have mode ${expected.toString(8)}`,
  );
}

test("atomically replaces a target through a same-directory temporary file", async (t) => {
  const directory = await temporaryDirectory(t);
  const targetPath = join(directory, "nested", "settings.json");
  const targetDirectory = dirname(targetPath);
  await mkdir(targetDirectory, { recursive: true });
  await writeFile(targetPath, "before", { mode: privateFileMode });

  let observedTemporaryPath: string | undefined;
  await atomicWriteFile(targetPath, new TextEncoder().encode("after\n"), {
    mode: privateFileMode,
    fsync: true,
    rename: async (temporaryPath, destinationPath) => {
      observedTemporaryPath = temporaryPath;
      assert.equal(
        dirname(temporaryPath),
        dirname(destinationPath),
        "the temporary file must live beside the target so rename remains atomic",
      );
      await rename(temporaryPath, destinationPath);
    },
  });

  assert.equal(await readFile(targetPath, "utf8"), "after\n");
  assert.notEqual(observedTemporaryPath, undefined);
  await assertPosixMode(targetPath, privateFileMode);
});

test("preserves an existing target and removes the temporary file when rename fails", async (t) => {
  const directory = await temporaryDirectory(t);
  const targetPath = join(directory, "settings.json");
  await writeFile(targetPath, "known-good", { mode: privateFileMode });

  let temporaryPath: string | undefined;
  await assert.rejects(
    () =>
      atomicWriteFile(targetPath, "replacement", {
        mode: privateFileMode,
        rename: async (from) => {
          temporaryPath = from;
          throw new Error("injected rename failure");
        },
      }),
    /injected rename failure/,
  );

  assert.equal(await readFile(targetPath, "utf8"), "known-good");
  if (temporaryPath === undefined) {
    throw new Error("the injected rename failure was not reached");
  }
  const failedTemporaryPath = temporaryPath;

  await assert.rejects(() => stat(failedTemporaryPath), { code: "ENOENT" });
  assert.equal(
    (await readdir(dirname(targetPath))).includes(basename(failedTemporaryPath)),
    false,
    "a failed atomic replacement must not leave its temporary file behind",
  );
  await assertPosixMode(targetPath, privateFileMode);
});


test(
  "preserves an unowned collision sentinel when exclusive temporary creation fails",
  async (t) => {
    const directory = await temporaryDirectory(t);
    const targetPath = join(directory, "settings.json");
    const collisionPath = join(directory, ".settings.json.forced-collision.tmp");
    await writeFile(targetPath, "known-good", { mode: privateFileMode });
    await writeFile(collisionPath, "outside-temp-sentinel", { mode: privateFileMode });

    await assert.rejects(
      () =>
        atomicWriteFile(targetPath, "replacement", {
          temporaryPath: () => collisionPath,
        }),
      { code: "EEXIST" },
    );

    assert.equal(await readFile(targetPath, "utf8"), "known-good");
    assert.equal(
      await readFile(collisionPath, "utf8"),
      "outside-temp-sentinel",
      "cleanup must not unlink a temporary path that exclusive creation never owned",
    );
  },
);
