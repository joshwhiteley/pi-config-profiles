import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { atomicWriteFile } from "../src/atomic-write.js";
import { createSnapshot, PI_ADAPTER } from "../src/adapters.js";
import { ProfileStore } from "../src/profile-store.js";
import type { ResolvedRuntime } from "../src/runtime-resolver.js";
import {
  ProfileApplyError,
  ProfileTransaction,
  type LiveRuntime,
} from "../src/transaction.js";
import type { AppliedState, ConfigSnapshot } from "../src/types.js";

const SECRET_SENTINEL = "SECRET_SENTINEL_must_not_escape_transaction_errors";
const fixedTime = new Date("2026-07-10T14:00:00.000Z");
const originalMode = 0o640;

type AtomicWriter = (
  targetPath: string,
  content: string | Uint8Array,
  options?: Parameters<typeof atomicWriteFile>[2],
) => Promise<void>;

interface LiveModel {
  readonly provider: string;
  readonly modelId: string;
  readonly name: string;
}

interface ApplySource {
  readonly profileName?: string;
  readonly recoveryId?: string;
}

class RecordingStore extends ProfileStore {
  failRecoveryWrite: Error | undefined;
  failStateWrite: Error | undefined;

  constructor(
    root: string,
    private readonly events: string[],
  ) {
    super(root, "pi", () => new Date(fixedTime));
  }

  override async writeRecovery(snapshot: ConfigSnapshot) {
    this.events.push("recovery-write");
    if (this.failRecoveryWrite !== undefined) {
      throw this.failRecoveryWrite;
    }
    return super.writeRecovery(snapshot);
  }

  override async writeState(state: AppliedState): Promise<void> {
    this.events.push("state-write");
    if (this.failStateWrite !== undefined) {
      throw this.failStateWrite;
    }
    await super.writeState(state);
  }
}

class FakeLiveRuntime implements LiveRuntime<LiveModel> {
  currentModel: LiveModel | undefined;
  thinkingLevel: string | undefined;
  failSetModel: ((model: LiveModel) => Error | undefined) | undefined;
  failSetThinking: ((level: string) => Error | undefined) | undefined;

  private readonly models = new Map<string, LiveModel>();
  private readonly apiKeys = new Map<LiveModel, string | undefined>();

  constructor(
    private readonly events: string[],
    originalModel: LiveModel,
    originalThinking: string,
  ) {
    this.currentModel = originalModel;
    this.thinkingLevel = originalThinking;
  }

  addModel(provider: string, modelId: string, apiKey: string | undefined): LiveModel {
    const model = { provider, modelId, name: modelId };
    this.models.set(this.key(provider, modelId), model);
    this.apiKeys.set(model, apiKey);
    return model;
  }

  resolveModel(provider: string, modelId: string): LiveModel | undefined {
    return this.models.get(this.key(provider, modelId));
  }

  async getApiKey(model: LiveModel): Promise<string | undefined> {
    this.events.push("preflight-auth");
    return this.apiKeys.get(model);
  }

  getCurrentModel(): LiveModel | undefined {
    return this.currentModel;
  }

  getThinkingLevel(): string | undefined {
    return this.thinkingLevel;
  }

  async setModel(model: LiveModel): Promise<boolean> {
    this.events.push(`live-set-model:${model.name}`);
    const failure = this.failSetModel?.(model);
    if (failure !== undefined) {
      this.currentModel = model;
      throw failure;
    }
    this.currentModel = model;
    return true;
  }

  setThinkingLevel(level: string): void {
    this.events.push(`live-set-thinking:${level}`);
    const failure = this.failSetThinking?.(level);
    if (failure !== undefined) {
      this.thinkingLevel = level;
      throw failure;
    }
    this.thinkingLevel = level;
  }

  private key(provider: string, modelId: string): string {
    return `${provider}/${modelId}`;
  }
}

interface ActiveWriteControl {
  primaryFailure: Error | undefined;
  rollbackFailure: Error | undefined;
  calls: number;
}

interface Fixture {
  readonly activePath: string;
  readonly atomicWrite: AtomicWriter;
  readonly events: string[];
  readonly live: FakeLiveRuntime;
  readonly oldModel: LiveModel;
  readonly originalBytes: Buffer;
  readonly originalText: string;
  readonly resolved: ResolvedRuntime;
  readonly store: RecordingStore;
  readonly writer: ActiveWriteControl;
  candidate(modelId?: string, thinkingLevel?: string, label?: string): ConfigSnapshot;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function configText(modelId: string, thinkingLevel: string, label: string): string {
  return [
    "{",
    '  "defaultProvider": "acme",',
    `  "defaultModel": "${modelId}",`,
    `  "defaultThinkingLevel": "${thinkingLevel}",`,
    `  "nonLiveSetting": "${label}",`,
    `  "credential": "${SECRET_SENTINEL}"`,
    "}",
    "",
  ].join("\n");
}

async function temporaryFixture(t: test.TestContext): Promise<Fixture> {
  const workspace = await mkdtemp(join(tmpdir(), "pi-config-profiles-transaction-"));
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  const activePath = join(workspace, "settings.json");
  const originalText = configText("old-model", "minimal", "original-full-config").replaceAll("\n", "\r\n");
  await writeFile(activePath, originalText, { mode: originalMode });
  if (process.platform !== "win32") {
    await chmod(activePath, originalMode);
  }

  const events: string[] = [];
  const oldModel: LiveModel = {
    provider: "acme",
    modelId: "old-model",
    name: "old-model",
  };
  const live = new FakeLiveRuntime(events, oldModel, "minimal");
  live.addModel(oldModel.provider, oldModel.modelId, "old-key");

  const store = new RecordingStore(join(workspace, "profile-store"), events);
  await store.initialize();
  const resolved: ResolvedRuntime = {
    kind: "pi",
    agentDir: workspace,
    configPath: activePath,
    fileName: "settings.json",
    adapter: PI_ADAPTER,
  };
  const writer: ActiveWriteControl = {
    primaryFailure: undefined,
    rollbackFailure: undefined,
    calls: 0,
  };
  const atomicWrite: AtomicWriter = async (targetPath, content, options) => {
    if (targetPath === activePath) {
      writer.calls += 1;
      events.push(writer.calls === 1 ? "active-replace" : "rollback-disk");
      const failure = writer.calls === 1 ? writer.primaryFailure : writer.rollbackFailure;
      if (failure !== undefined) throw failure;
    }
    await atomicWriteFile(targetPath, content, options);
  };

  return {
    activePath,
    atomicWrite,
    events,
    live,
    oldModel,
    originalBytes: await readFile(activePath),
    originalText,
    resolved,
    store,
    writer,
    candidate(modelId = "candidate-model", thinkingLevel = "high", label = "candidate-full-config") {
      live.addModel("acme", modelId, "candidate-key");
      return createSnapshot(resolved, configText(modelId, thinkingLevel, label));
    },
  };
}

function transaction(fixture: Fixture): ProfileTransaction<LiveModel> {
  return new ProfileTransaction({
    resolved: fixture.resolved,
    adapter: fixture.resolved.adapter,
    store: fixture.store,
    liveRuntime: fixture.live,
    activePath: fixture.activePath,
    readFileMode: async (path: string) => (await stat(path)).mode & 0o777,
    atomicWrite: fixture.atomicWrite,
  });
}

async function assertExactActiveFile(fixture: Fixture): Promise<void> {
  assert.deepEqual(
    await readFile(fixture.activePath),
    fixture.originalBytes,
    "the active file bytes must be restored exactly, including its CRLF spelling",
  );
  await assertMode(fixture.activePath, originalMode);
}

async function assertMode(path: string, expected: number): Promise<void> {
  if (process.platform === "win32") return;
  assert.equal(
    (await stat(path)).mode & 0o777,
    expected,
    `${path} must retain mode ${expected.toString(8)}`,
  );
}

async function assertNoPersistentTransactionEffects(fixture: Fixture): Promise<void> {
  await assertExactActiveFile(fixture);
  assert.deepEqual(await fixture.store.listRecovery(), []);
  assert.equal(await fixture.store.readState(), undefined);
  assert.equal(fixture.events.includes("recovery-write"), false);
  assert.equal(fixture.events.includes("active-replace"), false);
  assert.equal(fixture.events.includes("state-write"), false);
}

async function assertRedactedRejection(operation: () => Promise<unknown>): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(
      error.message.includes(SECRET_SENTINEL),
      false,
      "transaction errors must never expose profile source or secrets",
    );
    return true;
  });
}

test("rejects a malformed candidate before recovery, replacement, live mutation, or state persistence", async (t) => {
  const fixture = await temporaryFixture(t);
  fixture.live.addModel("acme", "candidate-model", "candidate-key");
  const malformedText = [
    "{",
    '  "defaultProvider": "acme",',
    '  "defaultModel": "candidate-model",',
    `  "credential": "${SECRET_SENTINEL}",`,
    '  "nonLiveSetting":',
    "}",
  ].join("\n");
  const malformedCandidate: ConfigSnapshot = {
    runtime: "pi",
    fileName: "settings.json",
    text: malformedText,
    sha256: sha256(malformedText),
    liveTarget: {
      provider: "acme",
      modelId: "candidate-model",
      thinkingLevel: "high",
    },
  };

  await assertRedactedRejection(() =>
    transaction(fixture).apply(malformedCandidate, { profileName: "malformed" }),
  );

  await assertNoPersistentTransactionEffects(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
});

for (const preflightCase of [
  {
    name: "the configured live model is unavailable",
    install: (fixture: Fixture): ConfigSnapshot => {
      const text = configText("unavailable-model", "high", "unavailable");
      return createSnapshot(fixture.resolved, text);
    },
  },
  {
    name: "the configured live model has no authenticated API key",
    install: (fixture: Fixture): ConfigSnapshot => {
      fixture.live.addModel("acme", "unauthenticated-model", undefined);
      const text = configText("unauthenticated-model", "high", "unauthenticated");
      return createSnapshot(fixture.resolved, text);
    },
  },
]) {
  test(`preflights without writes when ${preflightCase.name}`, async (t) => {
    const fixture = await temporaryFixture(t);
    const candidate = preflightCase.install(fixture);

    await assertRedactedRejection(() =>
      transaction(fixture).apply(candidate, { profileName: "blocked-profile" }),
    );

    await assertNoPersistentTransactionEffects(fixture);
    assert.equal(fixture.live.currentModel, fixture.oldModel);
    assert.equal(fixture.live.thinkingLevel, "minimal");
  });
}

test("stops after a recovery-write failure without replacing the active config or mutating live or applied state", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidate = fixture.candidate();
  fixture.store.failRecoveryWrite = new Error("recovery write failure");

  await assertRedactedRejection(() =>
    transaction(fixture).apply(candidate, { profileName: "candidate-profile" }),
  );

  assert.deepEqual(fixture.events, ["preflight-auth", "recovery-write"]);
  await assertExactActiveFile(fixture);
  assert.deepEqual(await fixture.store.listRecovery(), []);
  assert.equal(await fixture.store.readState(), undefined);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
});

test("restores the active disk bytes and original live model when setting the candidate model fails", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidate = fixture.candidate();
  fixture.live.failSetModel = (model) =>
    model.modelId === "candidate-model"
      ? new Error("primary live model failure")
      : undefined;

  await assertRedactedRejection(() =>
    transaction(fixture).apply(candidate, { profileName: "candidate-profile" }),
  );

  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
  assert.equal((await fixture.store.listRecovery()).length, 1);
  const rollbackDisk = fixture.events.indexOf("rollback-disk");
  assert.ok(rollbackDisk > fixture.events.indexOf("live-set-model:candidate-model"));
  assert.ok(fixture.events.indexOf("live-set-model:old-model") > rollbackDisk);
  assert.equal(fixture.events.includes("live-set-thinking:high"), false);
});

test("switches an initial live model, persists applied state after success, and truthfully marks the full-config restart requirement", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidate = fixture.candidate();

  const result = await transaction(fixture).apply(candidate, {
    profileName: "candidate-profile",
  });

  assert.deepEqual(fixture.events.slice(0, 3), [
    "preflight-auth",
    "recovery-write",
    "active-replace",
  ]);
  assert.equal(await readFile(fixture.activePath, "utf8"), candidate.text);
  await assertMode(fixture.activePath, originalMode);
  assert.equal(
    (await readFile(fixture.activePath, "utf8")).includes("candidate-full-config"),
    true,
    "the full disk configuration must include settings outside the live model subset",
  );
  assert.equal(fixture.live.currentModel?.modelId, "candidate-model");
  assert.equal(fixture.live.thinkingLevel, "high");

  const recovery = await fixture.store.readRecovery(result.recoveryId);
  assert.equal(recovery.text, fixture.originalText);
  const state = await fixture.store.readState();
  assert.ok(state, "state must not persist until the full transaction succeeds");
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.profileName, "candidate-profile");
  assert.equal(state.appliedSha256, candidate.sha256);

  assert.equal(result.runtime, "pi");
  assert.equal(result.activePath, fixture.activePath);
  assert.deepEqual(result.liveTarget, candidate.liveTarget);
  assert.equal(result.recoveryId, recovery.id);
  assert.equal(result.appliedSha256, candidate.sha256);
  assert.equal(result.restartRequired, true);
});

test("writes an immutable recovery before replacement, retains prior recoveries, and preserves the active file mode", async (t) => {
  const fixture = await temporaryFixture(t);
  const historical = fixture.candidate("historical-model", "low", "historical");
  const priorRecovery = await fixture.store.writeRecovery(historical);
  fixture.events.length = 0;
  const candidate = fixture.candidate("replacement-model", "high", "replacement");

  const result = await transaction(fixture).apply(candidate, {
    profileName: "replacement-profile",
  });

  assert.deepEqual(fixture.events.slice(0, 3), [
    "preflight-auth",
    "recovery-write",
    "active-replace",
  ]);
  const recoveries = await fixture.store.listRecovery();
  assert.equal(recoveries.length, 2, "each transaction must append, never replace recovery history");
  assert.equal((await fixture.store.readRecovery(priorRecovery.id)).text, historical.text);
  assert.equal((await fixture.store.readRecovery(result.recoveryId)).text, fixture.originalText);
  assert.equal(await readFile(fixture.activePath, "utf8"), candidate.text);
  await assertMode(fixture.activePath, originalMode);
});

test("rolls disk and live state back after a later live-thinking failure without persisting new state", async (t) => {
  const fixture = await temporaryFixture(t);
  const priorState: AppliedState = {
    schemaVersion: 1,
    profileName: "before-switch",
    appliedSha256: sha256("before-switch"),
    appliedAt: "2026-07-10T14:01:00.000Z",
  };
  await fixture.store.writeState(priorState);
  fixture.events.length = 0;
  const candidate = fixture.candidate();
  fixture.live.failSetThinking = (level) =>
    level === "high" ? new Error("primary live thinking failure") : undefined;

  await assertRedactedRejection(() =>
    transaction(fixture).apply(candidate, { profileName: "candidate-profile" }),
  );

  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.deepEqual(await fixture.store.readState(), priorState);
  const recoveries = await fixture.store.listRecovery();
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]?.text, fixture.originalText);
  const rollbackDisk = fixture.events.indexOf("rollback-disk");
  assert.ok(rollbackDisk > fixture.events.indexOf("live-set-thinking:high"));
  assert.ok(fixture.events.indexOf("live-set-model:old-model") > rollbackDisk);
  assert.ok(fixture.events.indexOf("live-set-thinking:minimal") > rollbackDisk);
});

test("reports the primary failure separately from disk and live rollback failures without exposing config source", async (t) => {
  const fixture = await temporaryFixture(t);
  const priorState: AppliedState = {
    schemaVersion: 1,
    profileName: "before-switch",
    appliedSha256: sha256("before-switch"),
    appliedAt: "2026-07-10T14:02:00.000Z",
  };
  await fixture.store.writeState(priorState);
  fixture.events.length = 0;
  const candidate = fixture.candidate();
  fixture.writer.rollbackFailure = new Error("rollback disk failure");
  fixture.live.failSetThinking = (level) =>
    level === "high" ? new Error("primary live thinking failure") : undefined;
  fixture.live.failSetModel = (model) =>
    model === fixture.oldModel && fixture.live.currentModel !== fixture.oldModel
      ? new Error("rollback live model failure")
      : undefined;

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.match(caught.message, /primary/i);
  assert.match(caught.message, /primary live thinking failure/i);
  assert.match(caught.message, /rollback/i);
  assert.match(caught.message, /rollback disk failure/i);
  assert.match(caught.message, /rollback live model failure/i);
  assert.equal(caught.message.includes(SECRET_SENTINEL), false);
  const recovery = (await fixture.store.listRecovery())[0];
  assert.ok(recovery, "the recovery record must survive even if rollback also fails");
  assert.equal(caught.message.includes(recovery.path), true);
  assert.deepEqual(await fixture.store.readState(), priorState);
  assert.equal(await readFile(fixture.activePath, "utf8"), candidate.text);
  assert.equal(fixture.events.includes("rollback-disk"), true);
  assert.equal(fixture.events.includes("live-set-model:old-model"), true);
});

test("preserves the original active bytes and mode when an atomic replacement is interrupted, without changing live or applied state", async (t) => {
  const fixture = await temporaryFixture(t);
  const priorState: AppliedState = {
    schemaVersion: 1,
    profileName: "before-switch",
    appliedSha256: sha256("before-switch"),
    appliedAt: "2026-07-10T14:03:00.000Z",
  };
  await fixture.store.writeState(priorState);
  fixture.events.length = 0;
  fixture.writer.primaryFailure = new Error("interrupted active rename");
  const candidate = fixture.candidate();

  await assertRedactedRejection(() =>
    transaction(fixture).apply(candidate, { profileName: "candidate-profile" }),
  );

  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.deepEqual(await fixture.store.readState(), priorState);
  assert.equal(fixture.events.includes("live-set-model:candidate-model"), false);
  assert.equal(fixture.events.includes("live-set-thinking:high"), false);
  const recoveries = await fixture.store.listRecovery();
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]?.text, fixture.originalText);
});

test("rolls disk and live state back when applied-state persistence fails after a completed live switch", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidate = fixture.candidate();
  fixture.store.failStateWrite = new Error("state persistence failure");

  await assertRedactedRejection(() =>
    transaction(fixture).apply(candidate, { profileName: "candidate-profile" }),
  );

  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
  assert.equal(fixture.events.includes("state-write"), true);
  assert.equal(fixture.events.includes("rollback-disk"), true);
  assert.equal(fixture.events.includes("live-set-model:old-model"), true);
  assert.equal(fixture.events.includes("live-set-thinking:minimal"), true);
  assert.equal((await fixture.store.listRecovery()).length, 1);
});

test("restores a named recovery only after preflight, appends a recovery of the current active config, and reports no named profile state", async (t) => {
  const fixture = await temporaryFixture(t);
  const namedRecoverySnapshot = fixture.candidate("recovery-model", "ultra", "recovery-source");
  const namedRecovery = await fixture.store.writeRecovery(namedRecoverySnapshot);
  fixture.events.length = 0;

  const result = await transaction(fixture).apply(namedRecoverySnapshot, {
    recoveryId: namedRecovery.id,
  } satisfies ApplySource);

  assert.deepEqual(fixture.events.slice(0, 3), [
    "preflight-auth",
    "recovery-write",
    "active-replace",
  ]);
  assert.equal(await readFile(fixture.activePath, "utf8"), namedRecoverySnapshot.text);
  assert.equal(fixture.live.currentModel?.modelId, "recovery-model");
  assert.equal(fixture.live.thinkingLevel, "ultra");

  const recoveries = await fixture.store.listRecovery();
  assert.equal(recoveries.length, 2, "recovery restore must append rather than consume its source");
  assert.equal((await fixture.store.readRecovery(namedRecovery.id)).text, namedRecoverySnapshot.text);
  assert.equal((await fixture.store.readRecovery(result.recoveryId)).text, fixture.originalText);
  assert.notEqual(result.recoveryId, namedRecovery.id);
  const restoredState = await fixture.store.readState();
  assert.ok(restoredState);
  assert.equal(restoredState.schemaVersion, 1);
  assert.equal(restoredState.appliedSha256, namedRecoverySnapshot.sha256);
  assert.equal(restoredState.profileName, undefined);
  assert.equal(result.restartRequired, true);
});
