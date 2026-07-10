import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { ProfileStore, validateProfileName } from "../src/profile-store.js";
import type { AppliedState, ConfigSnapshot, RuntimeKind } from "../src/types.js";

const SECRET_SENTINEL = "SECRET_SENTINEL_not_for_metadata";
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

async function temporaryStore(
  t: test.TestContext,
  runtime: RuntimeKind = "pi",
): Promise<{ root: string; store: ProfileStore }> {
  const workspace = await mkdtemp(join(tmpdir(), "pi-config-profiles-store-"));
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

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
