import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveRuntime } from "../src/runtime-resolver.js";

const SECRET_SENTINEL = "SECRET_SENTINEL_must_not_escape_runtime_errors";

type SupportedConfigFile = "settings.json" | "config.yml" | "config.yaml";

async function temporaryDirectory(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-config-profiles-runtime-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function writeConfig(
  directory: string,
  fileName: SupportedConfigFile,
  text: string,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, fileName), text);
}

function assertSafeResolutionError(
  error: unknown,
  inspectedPaths: readonly string[],
  expectedDescription: RegExp,
): boolean {
  assert.ok(error instanceof Error);
  assert.match(error.message, expectedDescription);
  for (const inspectedPath of inspectedPaths) {
    assert.equal(
      error.message.includes(inspectedPath),
      true,
      `the resolution error must identify ${inspectedPath}`,
    );
  }
  assert.equal(
    error.message.includes(SECRET_SENTINEL),
    false,
    "resolution errors must never expose configuration content",
  );
  return true;
}

for (const runtimeCase of [
  {
    name: "Pi settings.json",
    kind: "pi" as const,
    fileName: "settings.json" as const,
    text: '{"defaultProvider":"openai-codex","defaultModel":"gpt-5.6-sol"}\n',
  },
  {
    name: "OMP config.yml",
    kind: "omp" as const,
    fileName: "config.yml" as const,
    text: "modelRoles:\n  default: openai-codex/gpt-5.6-sol:high\n",
  },
  {
    name: "OMP config.yaml",
    kind: "omp" as const,
    fileName: "config.yaml" as const,
    text: "modelRoles:\n  default: openai-codex/gpt-5.6-sol:high\n",
  },
]) {
  test(`resolves ${runtimeCase.name} from the supplied custom agent directory`, async (t) => {
    const workspace = await temporaryDirectory(t);
    const agentDir = join(workspace, "named-profile-agent-dir");
    await writeConfig(agentDir, runtimeCase.fileName, runtimeCase.text);

    const resolved = await resolveRuntime(agentDir);

    assert.deepEqual(
      {
        kind: resolved.kind,
        agentDir: resolved.agentDir,
        configPath: resolved.configPath,
        fileName: resolved.fileName,
      },
      {
        kind: runtimeCase.kind,
        agentDir,
        configPath: join(agentDir, runtimeCase.fileName),
        fileName: runtimeCase.fileName,
      },
    );
  });
}

for (const fileName of ["settings.json", "config.yml", "config.yaml"] as const) {
  test(`rejects a ${fileName} symlink to a regular file outside the supplied agent directory`, async (t) => {
    const workspace = await temporaryDirectory(t);
    const agentDir = join(workspace, "agent-dir");
    const outsideConfigPath = join(workspace, "outside-config");
    await mkdir(agentDir, { recursive: true });
    await writeFile(outsideConfigPath, SECRET_SENTINEL);
    await symlink(outsideConfigPath, join(agentDir, fileName));

    let resolutionError: unknown;
    try {
      await resolveRuntime(agentDir);
    } catch (error) {
      resolutionError = error;
    }

    assert.equal(
      await readFile(outsideConfigPath, "utf8"),
      SECRET_SENTINEL,
      "runtime inspection must not mutate the external symlink target",
    );
    assert.notEqual(
      resolutionError,
      undefined,
      "a symlink candidate must be rejected rather than resolved as a supported config file",
    );
    assertSafeResolutionError(resolutionError, [
      join(agentDir, "settings.json"),
      join(agentDir, "config.yml"),
      join(agentDir, "config.yaml"),
    ], /no supported config|configuration/i);
  });
}

for (const fileName of ["settings.json", "config.yml", "config.yaml"] as const) {
  test(`rejects a ${fileName} directory because supported candidates must be regular files`, async (t) => {
    const agentDir = await temporaryDirectory(t);
    const candidateDirectory = join(agentDir, fileName);
    await mkdir(candidateDirectory);
    await writeFile(join(candidateDirectory, "secret.txt"), SECRET_SENTINEL);

    await assert.rejects(
      () => resolveRuntime(agentDir),
      (error: unknown) =>
        assertSafeResolutionError(error, [
          join(agentDir, "settings.json"),
          join(agentDir, "config.yml"),
          join(agentDir, "config.yaml"),
        ], /no supported config|configuration/i),
    );
  });
}

test("rejects a custom agent directory with no supported configuration without leaking contents", async (t) => {
  const agentDir = join(await temporaryDirectory(t), "empty-agent-dir");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "unrelated.txt"), SECRET_SENTINEL);

  await assert.rejects(
    () => resolveRuntime(agentDir),
    (error: unknown) =>
      assertSafeResolutionError(error, [
        join(agentDir, "settings.json"),
        join(agentDir, "config.yml"),
        join(agentDir, "config.yaml"),
      ], /no supported config|configuration/i),
  );
});

test("rejects both OMP YAML spellings without leaking either configuration", async (t) => {
  const agentDir = await temporaryDirectory(t);
  await writeConfig(
    agentDir,
    "config.yml",
    `modelRoles:\n  default: openai-codex/gpt-5.6-sol:high\nsecret: ${SECRET_SENTINEL}\n`,
  );
  await writeConfig(
    agentDir,
    "config.yaml",
    `modelRoles:\n  default: openai-codex/gpt-5.6-sol:ultra\nsecret: ${SECRET_SENTINEL}\n`,
  );

  await assert.rejects(
    () => resolveRuntime(agentDir),
    (error: unknown) =>
      assertSafeResolutionError(error, [
        join(agentDir, "config.yml"),
        join(agentDir, "config.yaml"),
      ], /ambiguous/i),
  );
});

test("rejects a Pi and OMP configuration collision without leaking either configuration", async (t) => {
  const agentDir = await temporaryDirectory(t);
  await writeConfig(
    agentDir,
    "settings.json",
    `{"defaultProvider":"openai-codex","secret":"${SECRET_SENTINEL}"}\n`,
  );
  await writeConfig(
    agentDir,
    "config.yml",
    `modelRoles:\n  default: openai-codex/gpt-5.6-sol:high\nsecret: ${SECRET_SENTINEL}\n`,
  );

  await assert.rejects(
    () => resolveRuntime(agentDir),
    (error: unknown) =>
      assertSafeResolutionError(error, [
        join(agentDir, "settings.json"),
        join(agentDir, "config.yml"),
      ], /ambiguous/i),
  );
});
