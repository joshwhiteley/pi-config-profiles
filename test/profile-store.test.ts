import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { ProfileStore, validateProfileName } from "../src/profile-store.js";
import { atomicWriteFile } from "../src/atomic-write.js";
import type { AppliedState, ConfigSnapshot, RuntimeKind } from "../src/types.js";

const SECRET_SENTINEL = "SECRET_SENTINEL_not_for_metadata";
const OUTSIDE_SENTINEL = "outside profile data must survive";
const fixedTime = new Date("2026-07-10T12:34:56.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function snapshot(
  runtime: RuntimeKind,
  text: string,
): ConfigSnapshot {
  return {
    runtime,
    fileName: runtime === "pi" ? "settings.json" : "config.yml",
    text,
    sha256: sha256(text),
    liveTarget: {
      provider: runtime === "pi" ? "openai" : "anthropic",
      modelId: runtime === "pi" ? "gpt-5.4" : "claude-opus-4-6",
      thinkingLevel: "high",
    },
  };
}

function exactPiSource(label: string): string {
  return [
    "{",
    '  "model": "gpt-5.4",',
    `  "apiKey": "${SECRET_SENTINEL}",`,
    `  "label": "${label}"`,
    "}",
    "",
  ].join("\n");
}

async function temporaryWorkspace(t: test.TestContext): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "pi-config-profiles-store-"));
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true });
  });
  return workspace;
}

async function temporaryStore(
  t: test.TestContext,
  runtime: RuntimeKind = "pi",
): Promise<{ root: string; store: ProfileStore }> {
  const workspace = await temporaryWorkspace(t);
  const root = join(workspace, "config-profiles");
  const store = new ProfileStore(root, runtime, () => new Date(fixedTime));
  await store.initialize();
  return { root, store };
}

async function assertPosixMode(path: string, expected: number): Promise<void> {
  if (process.platform === "win32") return;

  assert.equal(
    (await stat(path)).mode & 0o777,
    expected,
    `${path} must have mode ${expected.toString(8)}`,
  );
}

function symlinkCreationWasDenied(error: unknown): boolean {
  if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return ["EACCES", "EOPNOTSUPP", "EPERM", "ENOTSUP"].includes(error.code);
  }
  return false;
}

async function createSymlinkOrSkip(
  t: test.TestContext,
  target: string,
  linkPath: string,
  type: "dir" | "file",
): Promise<boolean> {
  if (process.platform === "win32") {
    t.skip("symbolic-link safety is exercised on POSIX filesystems");
    return false;
  }

  try {
    await symlink(target, linkPath, type);
    return true;
  } catch (error) {
    if (symlinkCreationWasDenied(error)) {
      t.skip(`the platform denied symbolic-link creation: ${String(error)}`);
      return false;
    }
    throw error;
  }
}

function assertRedactedJsonError(error: unknown): boolean {
  assert.ok(error instanceof Error);
  assert.match(error.message, /Invalid JSON in/);
  assert.equal(error.message.includes(SECRET_SENTINEL), false);
  return true;
}

async function storeWithPoisonedMetadataName(
  t: test.TestContext,
  name: string,
): Promise<{ store: ProfileStore; expectedHash: string }> {
  const { root, store } = await temporaryStore(t);
  const stored = await store.save("codex", snapshot("pi", exactPiSource("metadata")));
  const metadataPath = join(root, "profiles", "codex", "metadata.json");
  await writeFile(
    metadataPath,
    `${JSON.stringify({ ...stored.metadata, name }, null, 2)}\n`,
  );
  return { store, expectedHash: stored.metadata.sha256 };
}

function metadataFailingAtomicWriter(
  shouldFail: () => boolean,
): typeof atomicWriteFile {
  return async (
    targetPath: string,
    content: string | Uint8Array,
    options?: Parameters<typeof atomicWriteFile>[2],
  ): Promise<void> => {
    if (shouldFail() && basename(targetPath) === "metadata.json") {
      throw new Error("injected metadata write failure");
    }
    await atomicWriteFile(targetPath, content, options);
  };
}

test("accepts safe profile names and rejects reserved or traversal names", () => {
  for (const name of ["codex", "gpt-5.4_v2", "release.candidate"]) {
    assert.equal(validateProfileName(name), name);
  }

  for (const name of [
    "",
    ".hidden",
    "../escape",
    "pi/config",
    "pi\\config",
    "name with spaces",
    "-leading-dash",
    "x".repeat(65),
  ]) {
    assert.throws(() => validateProfileName(name), /invalid profile name/i);
  }

  assert.throws(() => validateProfileName("save"), /reserved/i);
});

test("saves exact source text without serializing secrets into metadata", async (t) => {
  const { root, store } = await temporaryStore(t);
  const storedSnapshot = snapshot("pi", exactPiSource("original"));

  await assert.rejects(() => store.save("../escape", storedSnapshot), /invalid profile name/i);
  await store.save("codex", storedSnapshot);

  const stored = await store.read("codex");
  assert.equal(stored.text, storedSnapshot.text);
  assert.equal(JSON.stringify(stored.metadata).includes(SECRET_SENTINEL), false);
  assert.equal(stored.metadata.sha256, storedSnapshot.sha256);

  const metadataPath = join(root, "profiles", "codex", "metadata.json");
  const metadataText = await readFile(metadataPath, "utf8");
  assert.equal(metadataText.includes(SECRET_SENTINEL), false);
  assert.equal(metadataText.endsWith("\n"), true);
  await assertPosixMode(join(root, "profiles", "codex"), 0o700);
  await assertPosixMode(metadataPath, 0o600);
  await assertPosixMode(
    join(root, "profiles", "codex", storedSnapshot.fileName),
    0o600,
  );
});

test("refuses overwrite, updates an existing profile, and matches only its exact hash", async (t) => {
  const { store } = await temporaryStore(t);
  const initial = snapshot("pi", exactPiSource("original"));
  const updated = snapshot("pi", exactPiSource("updated"));

  await store.save("codex", initial);
  await assert.rejects(() => store.save("codex", initial), /already exists/i);
  await store.update("codex", updated);

  assert.equal((await store.read("codex")).text, updated.text);
  assert.deepEqual(
    (await store.list()).map((metadata) => metadata.name),
    ["codex"],
  );
  assert.equal(await store.matchActiveHash(initial.sha256), undefined);
  assert.equal(await store.matchActiveHash(updated.sha256), "codex");
});

test("separates Pi and OMP profiles and refuses a snapshot from another runtime", async (t) => {
  const { root, store: piStore } = await temporaryStore(t, "pi");
  const ompStore = new ProfileStore(root, "omp", () => new Date(fixedTime));
  await ompStore.initialize();

  const piSnapshot = snapshot("pi", exactPiSource("pi-only"));
  const ompSnapshot = snapshot("omp", "modelRoles:\n  default: claude-opus-4-6\n");
  await piStore.save("pi-only", piSnapshot);
  await ompStore.save("omp-only", ompSnapshot);

  assert.deepEqual(
    (await piStore.list()).map((metadata) => metadata.name),
    ["pi-only"],
  );
  assert.deepEqual(
    (await ompStore.list()).map((metadata) => metadata.name),
    ["omp-only"],
  );
  await assert.rejects(() => piStore.save("wrong-runtime", ompSnapshot), /runtime/i);
});

test("persists recovery and applied state while delete leaves recovery intact", async (t) => {
  const { root, store } = await temporaryStore(t);
  const storedSnapshot = snapshot("pi", exactPiSource("recovery"));
  const state: AppliedState = {
    schemaVersion: 1,
    profileName: "codex",
    appliedSha256: storedSnapshot.sha256,
    appliedAt: "2026-07-10T12:35:00.000Z",
  };

  await store.save("codex", storedSnapshot);
  const recovery = await store.writeRecovery(storedSnapshot);
  await store.writeState(state);

  const reopened = new ProfileStore(root, "pi", () => new Date(fixedTime));
  await reopened.initialize();
  assert.deepEqual(await reopened.readState(), state);
  assert.deepEqual(
    (await reopened.listRecovery()).map((entry) => entry.id),
    [recovery.id],
  );
  assert.equal((await reopened.readRecovery(recovery.id)).text, storedSnapshot.text);
  assert.equal(
    (
      await readFile(
        join(root, "recovery", recovery.id, "metadata.json"),
        "utf8",
      )
    ).includes(SECRET_SENTINEL),
    false,
  );

  await reopened.remove("codex");
  assert.deepEqual(
    (await reopened.list()).map((metadata) => metadata.name),
    [],
  );
  assert.deepEqual(
    (await reopened.listRecovery()).map((entry) => entry.id),
    [recovery.id],
  );

  await assertPosixMode(root, 0o700);
  await assertPosixMode(join(root, "profiles"), 0o700);
  await assertPosixMode(join(root, "recovery"), 0o700);
  await assertPosixMode(join(root, "state.json"), 0o600);
  await assertPosixMode(join(root, "recovery", recovery.id), 0o700);
  await assertPosixMode(join(root, "recovery", recovery.id, "metadata.json"), 0o600);
  await assertPosixMode(
    join(root, "recovery", recovery.id, storedSnapshot.fileName),
    0o600,
  );
});

test("refuses a symlinked root without touching the outside directory", async (t) => {
  const workspace = await temporaryWorkspace(t);
  const root = join(workspace, "config-profiles");
  const outsideDirectory = join(workspace, "outside-root");
  const sentinelPath = join(outsideDirectory, "outside-sentinel.txt");
  await mkdir(outsideDirectory);
  await writeFile(sentinelPath, OUTSIDE_SENTINEL);
  if (process.platform !== "win32") {
    await chmod(outsideDirectory, 0o755);
  }
  if (!(await createSymlinkOrSkip(t, outsideDirectory, root, "dir"))) return;

  const store = new ProfileStore(root, "pi", () => new Date(fixedTime));
  await assert.rejects(() => store.initialize(), /symbolic link|symlink/i);

  assert.equal(await readFile(sentinelPath, "utf8"), OUTSIDE_SENTINEL);
  assert.deepEqual(await readdir(outsideDirectory), ["outside-sentinel.txt"]);
  await assertPosixMode(outsideDirectory, 0o755);
});

test("refuses a symlinked profiles container without writing outside the store", async (t) => {
  const { root, store } = await temporaryStore(t);
  const outsideProfiles = join(dirname(root), "outside-profiles");
  const sentinelPath = join(outsideProfiles, "outside-sentinel.txt");
  await mkdir(outsideProfiles);
  await writeFile(sentinelPath, OUTSIDE_SENTINEL);
  await rm(join(root, "profiles"), { recursive: true, force: true });
  if (
    !(await createSymlinkOrSkip(
      t,
      outsideProfiles,
      join(root, "profiles"),
      "dir",
    ))
  ) {
    return;
  }

  await assert.rejects(
    () => store.save("escaped", snapshot("pi", exactPiSource("escaped"))),
    /symbolic link|symlink/i,
  );

  assert.equal(await readFile(sentinelPath, "utf8"), OUTSIDE_SENTINEL);
  await assert.rejects(() => stat(join(outsideProfiles, "escaped")), { code: "ENOENT" });
});

test("refuses a symlinked profiles container without deleting an outside profile", async (t) => {
  const { root, store } = await temporaryStore(t);
  const outsideRoot = join(dirname(root), "outside-store");
  const outsideStore = new ProfileStore(
    outsideRoot,
    "pi",
    () => new Date(fixedTime),
  );
  const storedSnapshot = snapshot("pi", exactPiSource("outside-profile"));
  await outsideStore.initialize();
  await outsideStore.save("victim", storedSnapshot);
  const outsideProfile = join(outsideRoot, "profiles", "victim");
  const sentinelPath = join(outsideProfile, "outside-sentinel.txt");
  await writeFile(sentinelPath, OUTSIDE_SENTINEL);
  await rm(join(root, "profiles"), { recursive: true, force: true });
  if (
    !(await createSymlinkOrSkip(
      t,
      join(outsideRoot, "profiles"),
      join(root, "profiles"),
      "dir",
    ))
  ) {
    return;
  }

  await assert.rejects(() => store.remove("victim"), /symbolic link|symlink/i);

  assert.equal(
    await readFile(join(outsideProfile, storedSnapshot.fileName), "utf8"),
    storedSnapshot.text,
  );
  assert.equal(await readFile(sentinelPath, "utf8"), OUTSIDE_SENTINEL);
});

test("refuses a symlinked recovery container without creating outside recovery data", async (t) => {
  const { root, store } = await temporaryStore(t);
  const outsideRecovery = join(dirname(root), "outside-recovery");
  const sentinelPath = join(outsideRecovery, "outside-sentinel.txt");
  await mkdir(outsideRecovery);
  await writeFile(sentinelPath, OUTSIDE_SENTINEL);
  await rm(join(root, "recovery"), { recursive: true, force: true });
  if (
    !(await createSymlinkOrSkip(
      t,
      outsideRecovery,
      join(root, "recovery"),
      "dir",
    ))
  ) {
    return;
  }

  await assert.rejects(
    () => store.writeRecovery(snapshot("pi", exactPiSource("escaped-recovery"))),
    /symbolic link|symlink/i,
  );

  assert.equal(await readFile(sentinelPath, "utf8"), OUTSIDE_SENTINEL);
  assert.deepEqual(await readdir(outsideRecovery), ["outside-sentinel.txt"]);
});

test("refuses final metadata, config, and state symlinks without reading outside data", async (t) => {
  const { root, store } = await temporaryStore(t);
  const storedSnapshot = snapshot("pi", exactPiSource("symlink-files"));
  await store.save("codex", storedSnapshot);
  await store.writeState({
    schemaVersion: 1,
    profileName: "codex",
    appliedSha256: storedSnapshot.sha256,
    appliedAt: "2026-07-10T12:35:00.000Z",
  });

  const cases = [
    {
      label: "metadata",
      path: join(root, "profiles", "codex", "metadata.json"),
      read: () => store.read("codex"),
    },
    {
      label: "config",
      path: join(root, "profiles", "codex", storedSnapshot.fileName),
      read: () => store.read("codex"),
    },
    {
      label: "state",
      path: join(root, "state.json"),
      read: () => store.readState(),
    },
  ];

  for (const { label, path, read } of cases) {
    const originalText = await readFile(path, "utf8");
    const outsidePath = join(root, `outside-${label}.txt`);
    await writeFile(outsidePath, `${OUTSIDE_SENTINEL}:${label}`);
    await rm(path, { force: true });
    if (!(await createSymlinkOrSkip(t, outsidePath, path, "file"))) return;

    await assert.rejects(read, /expected a regular file/i);
    assert.equal(await readFile(outsidePath, "utf8"), `${OUTSIDE_SENTINEL}:${label}`);

    await rm(path, { force: true });
    await writeFile(path, originalText);
  }
});

test("does not report a profile as exact after persisted config text no longer matches metadata", async (t) => {
  const { root, store } = await temporaryStore(t);
  const storedSnapshot = snapshot("pi", exactPiSource("hash-original"));
  await store.save("codex", storedSnapshot);
  await writeFile(
    join(root, "profiles", "codex", storedSnapshot.fileName),
    exactPiSource("hash-tampered"),
  );

  await assert.rejects(() => store.read("codex"), /hash does not match metadata/i);
  assert.equal(await store.matchActiveHash(storedSnapshot.sha256), undefined);
});

test("rejects an unsafe persisted metadata name before list or match exposes it", async (t) => {
  const { store, expectedHash } = await storeWithPoisonedMetadataName(t, "../outside");

  await assert.rejects(() => store.list(), /metadata|profile name|reserved|identity/i);
  await assert.rejects(
    () => store.matchActiveHash(expectedHash),
    /metadata|profile name|reserved|identity/i,
  );
});

test("rejects a reserved persisted metadata name before list or match exposes it", async (t) => {
  const { store, expectedHash } = await storeWithPoisonedMetadataName(t, "save");

  await assert.rejects(() => store.list(), /metadata|profile name|reserved|identity/i);
  await assert.rejects(
    () => store.matchActiveHash(expectedHash),
    /metadata|profile name|reserved|identity/i,
  );
});

test("rejects a persisted metadata name that differs from its storage identity", async (t) => {
  const { store, expectedHash } = await storeWithPoisonedMetadataName(t, "other-profile");

  await assert.rejects(() => store.list(), /metadata|profile name|reserved|identity/i);
  await assert.rejects(
    () => store.matchActiveHash(expectedHash),
    /metadata|profile name|reserved|identity/i,
  );
});

test("redacts malformed metadata and state parse failures", async (t) => {
  const { root, store } = await temporaryStore(t);
  const storedSnapshot = snapshot("pi", exactPiSource("parse-errors"));
  const malformedJson = `{"leaked":"${SECRET_SENTINEL}"`;
  const metadataPath = join(root, "profiles", "codex", "metadata.json");
  const statePath = join(root, "state.json");
  await store.save("codex", storedSnapshot);
  await store.writeState({
    schemaVersion: 1,
    profileName: "codex",
    appliedSha256: storedSnapshot.sha256,
    appliedAt: "2026-07-10T12:35:00.000Z",
  });
  const metadataText = await readFile(metadataPath, "utf8");

  await writeFile(metadataPath, malformedJson);
  await assert.rejects(() => store.read("codex"), assertRedactedJsonError);

  await writeFile(metadataPath, metadataText);
  await writeFile(statePath, malformedJson);
  await assert.rejects(() => store.readState(), assertRedactedJsonError);
});

test("rejects direct foreign-runtime reads and removes without deleting the profile", async (t) => {
  const { root, store: piStore } = await temporaryStore(t, "pi");
  const ompStore = new ProfileStore(root, "omp", () => new Date(fixedTime));
  const piSnapshot = snapshot("pi", exactPiSource("foreign-runtime"));
  await ompStore.initialize();
  await piStore.save("pi-only", piSnapshot);

  await assert.rejects(() => ompStore.read("pi-only"), /runtime/i);
  await assert.rejects(() => ompStore.remove("pi-only"), /runtime/i);
  assert.equal((await piStore.read("pi-only")).text, piSnapshot.text);
});

test("rolls back an update when writing replacement metadata fails", async (t) => {
  const workspace = await temporaryWorkspace(t);
  const root = join(workspace, "config-profiles");
  let failMetadataWrite = false;
  const store = new ProfileStore(
    root,
    "pi",
    () => new Date(fixedTime),
    metadataFailingAtomicWriter(() => failMetadataWrite),
  );
  const initial = snapshot("pi", exactPiSource("rollback-original"));
  const replacement = snapshot("pi", exactPiSource("rollback-replacement"));
  await store.initialize();
  await store.save("codex", initial);

  failMetadataWrite = true;
  await assert.rejects(() => store.update("codex", replacement), /injected metadata write failure/);

  const stored = await store.read("codex");
  assert.equal(stored.text, initial.text);
  assert.equal(stored.metadata.sha256, initial.sha256);
});

test("moves an OMP profile between config.yml and config.yaml without retaining the obsolete file", async (t) => {
  const { root, store } = await temporaryStore(t, "omp");
  const initial = snapshot("omp", "modelRoles:\n  default: claude-opus-4-6\n");
  const replacement: ConfigSnapshot = {
    ...snapshot("omp", "modelRoles:\n  default: claude-sonnet-4-5\n"),
    fileName: "config.yaml",
  };
  await store.save("omp-profile", initial);
  await store.update("omp-profile", replacement);

  const stored = await store.read("omp-profile");
  assert.equal(stored.text, replacement.text);
  assert.equal(stored.metadata.fileName, "config.yaml");
  assert.equal(
    await readFile(join(root, "profiles", "omp-profile", "config.yaml"), "utf8"),
    replacement.text,
  );
  await assert.rejects(
    () => readFile(join(root, "profiles", "omp-profile", "config.yml"), "utf8"),
    { code: "ENOENT" },
  );
});

test("preserves prior recovery entries when a later recovery metadata write fails", async (t) => {
  const workspace = await temporaryWorkspace(t);
  const root = join(workspace, "config-profiles");
  let failMetadataWrite = false;
  const store = new ProfileStore(
    root,
    "pi",
    () => new Date(fixedTime),
    metadataFailingAtomicWriter(() => failMetadataWrite),
  );
  const storedSnapshot = snapshot("pi", exactPiSource("recovery-rollback"));
  await store.initialize();
  const prior = await store.writeRecovery(storedSnapshot);

  failMetadataWrite = true;
  await assert.rejects(
    () => store.writeRecovery(storedSnapshot),
    /injected metadata write failure/,
  );

  const recoveries = await store.listRecovery();
  assert.deepEqual(
    recoveries.map((recovery) => recovery.id),
    [prior.id],
  );
  assert.equal(recoveries[0]?.text, storedSnapshot.text);
});

test("clears an existing applied state by removing its persisted state file", async (t) => {
  const { root, store } = await temporaryStore(t);
  const storedSnapshot = snapshot("pi", exactPiSource("clear-existing-state"));
  await store.writeState({
    schemaVersion: 1,
    profileName: "codex",
    appliedSha256: storedSnapshot.sha256,
    appliedAt: "2026-07-10T12:36:00.000Z",
  });

  await store.clearState();

  assert.equal(await store.readState(), undefined);
  await assert.rejects(() => stat(join(root, "state.json")), { code: "ENOENT" });
});

test("clears an absent applied state idempotently", async (t) => {
  const { store } = await temporaryStore(t);

  await store.clearState();
  await store.clearState();

  assert.equal(await store.readState(), undefined);
});

test("refuses a symbolic-link state path while leaving its target untouched", async (t) => {
  const { root, store } = await temporaryStore(t);
  const statePath = join(root, "state.json");
  const outsideStatePath = join(root, "outside-state.json");
  const outsideText = `${OUTSIDE_SENTINEL}:symlinked-state`;
  await writeFile(outsideStatePath, outsideText);
  if (!(await createSymlinkOrSkip(t, outsideStatePath, statePath, "file"))) return;

  await assert.rejects(() => store.clearState(), /regular file|symbolic link|symlink/i);

  assert.equal(await readFile(outsideStatePath, "utf8"), outsideText);
  assert.equal((await lstat(statePath)).isSymbolicLink(), true);
});

test("refuses a non-regular state path while leaving its contents untouched", async (t) => {
  const { root, store } = await temporaryStore(t);
  const statePath = join(root, "state.json");
  const nestedSentinelPath = join(statePath, "outside-sentinel.txt");
  await mkdir(statePath);
  await writeFile(nestedSentinelPath, OUTSIDE_SENTINEL);

  await assert.rejects(() => store.clearState(), /regular file|invalid managed file/i);

  assert.equal(await readFile(nestedSentinelPath, "utf8"), OUTSIDE_SENTINEL);
  assert.equal((await stat(statePath)).isDirectory(), true);
});
