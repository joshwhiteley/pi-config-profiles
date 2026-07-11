import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { atomicWriteFile } from "../src/atomic-write.js";
import type { ConfigAdapter } from "../src/adapters.js";
import { createSnapshot, PI_ADAPTER } from "../src/adapters.js";
import { ProfileStore } from "../src/profile-store.js";
import type { ResolvedRuntime } from "../src/runtime-resolver.js";
import {
  ProfileApplyError,
  ProfileTransaction,
  type LiveRuntime,
} from "../src/transaction.js";
import type { AppliedState, ApplyResult, ConfigSnapshot } from "../src/types.js";

const SECRET_SENTINEL = "SECRET_SENTINEL_must_not_escape_transaction_errors";
const MODEL_UPDATE_AFTER_POSSIBLE_MUTATION =
  "Live model update failed after possible mutation.";
const THINKING_UPDATE_AFTER_POSSIBLE_MUTATION =
  "Live thinking update failed after possible mutation.";
const MODEL_ROLLBACK_FAILURE = "Live model rollback failed.";
const THINKING_INSPECTION_ROLLBACK_FAILURE =
  "Current thinking level could not be read during rollback.";
const THINKING_ROLLBACK_FAILURE = "Live thinking rollback failed.";
const STATE_PERSISTENCE_AFTER_POSSIBLE_MUTATION =
  "Applied-state persistence failure after possible mutation.";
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
  readonly providerCredential?: string;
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

  override async readRecovery(recoveryId: string) {
    this.events.push("recovery-read");
    return super.readRecovery(recoveryId);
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

class CommitThenThrowStateStore extends RecordingStore {
  failAfterStateWrite: Error | undefined;
  failRollbackStateWrite: Error | undefined;

  override async writeState(state: AppliedState): Promise<void> {
    await super.writeState(state);
    const primaryFailure = this.failAfterStateWrite;
    this.failAfterStateWrite = undefined;
    if (primaryFailure !== undefined) throw primaryFailure;

    const rollbackFailure = this.failRollbackStateWrite;
    this.failRollbackStateWrite = undefined;
    if (rollbackFailure !== undefined) throw rollbackFailure;
  }
}

class FakeLiveRuntime implements LiveRuntime<LiveModel> {
  currentModel: LiveModel | undefined;
  thinkingLevel: string | undefined;
  failSetModel: ((model: LiveModel) => Error | undefined) | undefined;
  failSetThinking: ((level: string) => Error | undefined) | undefined;
  resetThinkingOnModelChange = false;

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

  addModel(
    provider: string,
    modelId: string,
    apiKey: string | undefined,
    providerCredential?: string,
  ): LiveModel {
    const model: LiveModel = {
      provider,
      modelId,
      name: modelId,
      ...(providerCredential === undefined ? {} : { providerCredential }),
    };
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
    this.currentModel = model;
    if (this.resetThinkingOnModelChange) {
      this.thinkingLevel = undefined;
    }
    if (failure !== undefined) {
      throw failure;
    }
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
  primaryFailureAfterWrite: Error | undefined;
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

type StoreFactory = (root: string, events: string[]) => RecordingStore;

async function temporaryFixture(
  t: test.TestContext,
  createStore: StoreFactory = (root, events) => new RecordingStore(root, events),
): Promise<Fixture> {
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

  const store = createStore(join(workspace, "profile-store"), events);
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
    primaryFailureAfterWrite: undefined,
  };
  const atomicWrite: AtomicWriter = async (targetPath, content, options) => {
    if (targetPath === activePath) {
      writer.calls += 1;
      events.push(writer.calls === 1 ? "active-replace" : "rollback-disk");
      const failure = writer.calls === 1 ? writer.primaryFailure : writer.rollbackFailure;
      if (failure !== undefined) throw failure;
    }
    await atomicWriteFile(targetPath, content, options);
    if (
      targetPath === activePath &&
      writer.calls === 1 &&
      writer.primaryFailureAfterWrite !== undefined
    ) {
      throw writer.primaryFailureAfterWrite;
    }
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

interface TransactionOverrides {
  readonly adapter?: ConfigAdapter;
  readonly liveRuntime?: LiveRuntime<LiveModel>;
  readonly readFileMode?: (path: string) => Promise<number>;
}

function liveRuntimeWith(
  fixture: Fixture,
  overrides: Partial<LiveRuntime<LiveModel>>,
): LiveRuntime<LiveModel> {
  return {
    resolveModel: overrides.resolveModel ?? fixture.live.resolveModel.bind(fixture.live),
    getApiKey: overrides.getApiKey ?? fixture.live.getApiKey.bind(fixture.live),
    getCurrentModel:
      overrides.getCurrentModel ?? fixture.live.getCurrentModel.bind(fixture.live),
    getThinkingLevel:
      overrides.getThinkingLevel ?? fixture.live.getThinkingLevel.bind(fixture.live),
    setModel: overrides.setModel ?? fixture.live.setModel.bind(fixture.live),
    setThinkingLevel:
      overrides.setThinkingLevel ?? fixture.live.setThinkingLevel.bind(fixture.live),
  };
}

function transaction(
  fixture: Fixture,
  overrides: TransactionOverrides = {},
): ProfileTransaction<LiveModel> {
  const readFileMode =
    overrides.readFileMode ??
    (async (path: string) => (await stat(path)).mode & 0o777);

  return new ProfileTransaction({
    resolved: fixture.resolved,
    adapter: overrides.adapter ?? fixture.resolved.adapter,
    store: fixture.store,
    liveRuntime: overrides.liveRuntime ?? fixture.live,
    activePath: fixture.activePath,
    readFileMode,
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

async function assertStaticLocationRejection(
  operation: () => Promise<unknown>,
  rawMarker: string,
  expectedLocation: RegExp,
  sourceTexts: readonly string[],
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof ProfileApplyError);
    assert.match(error.primaryFailure, expectedLocation);
    assert.equal(
      error.message.includes(rawMarker),
      false,
      "a dependency's raw error text must not be surfaced",
    );
    for (const sourceText of sourceTexts) {
      assert.equal(
        error.message.includes(sourceText),
        false,
        "transaction errors must not expose source configuration",
      );
    }
    assert.equal(error.message.includes(SECRET_SENTINEL), false);
    return true;
  });
}
function assertNoSecretsInProfileApplyError(
  error: ProfileApplyError,
  secrets: readonly string[],
): void {
  const errorSurfaces = [
    error.primaryFailure,
    error.diskRollbackFailure,
    error.stateRollbackFailure,
    ...error.liveRollbackFailures,
    error.recoveryPath,
    error.message,
  ];

  for (const secret of secrets) {
    for (const surface of errorSurfaces) {
      assert.equal(
        surface?.includes(secret) ?? false,
        false,
        "no structured or public transaction error surface may expose a live-runtime secret",
      );
    }
  }
}


test("rejects a malformed named-recovery candidate before reading recovery or applying side effects", async (t) => {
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
  const namedRecovery = await fixture.store.writeRecovery(malformedCandidate);
  fixture.events.length = 0;

  await assert.rejects(
    () =>
      transaction(fixture).apply(malformedCandidate, {
        recoveryId: namedRecovery.id,
      } satisfies ApplySource),
    (error: unknown) => {
      assert.ok(error instanceof ProfileApplyError);
      assert.match(error.primaryFailure, /candidate configuration could not be parsed/i);
      assert.equal(
        error.message.includes(SECRET_SENTINEL),
        false,
        "transaction errors must never expose profile source or secrets",
      );
      return true;
    },
  );

  await assertExactActiveFile(fixture);
  assert.deepEqual(
    (await fixture.store.listRecovery()).map((entry) => entry.id),
    [namedRecovery.id],
  );
  assert.equal(await fixture.store.readState(), undefined);
  assert.deepEqual(fixture.events, []);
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
  fixture.store.failRecoveryWrite = new Error(`recovery write failure: ${SECRET_SENTINEL}`);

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

  const result: ApplyResult = await transaction(fixture).apply(candidate, {
    profileName: "candidate-profile",
  });

  assert.deepEqual(fixture.events, [
    "preflight-auth",
    "recovery-write",
    "active-replace",
    "live-set-model:candidate-model",
    "live-set-thinking:high",
    "state-write",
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
  fixture.writer.rollbackFailure = new Error(`rollback disk failure: ${SECRET_SENTINEL}`);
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
  assert.equal(caught.primaryFailure, THINKING_UPDATE_AFTER_POSSIBLE_MUTATION);
  assert.match(caught.message, /rollback/i);
  assert.match(caught.message, /rollback disk failure/i);
  assert.deepEqual(caught.liveRollbackFailures, [MODEL_ROLLBACK_FAILURE]);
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
  fixture.writer.primaryFailure = new Error(`interrupted active rename: ${SECRET_SENTINEL}`);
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

test("restores prior thinking after a model switch resets it and applied-state persistence fails", async (t) => {
  const fixture = await temporaryFixture(t);
  const priorState: AppliedState = {
    schemaVersion: 1,
    profileName: "before-implicit-thinking-reset",
    appliedSha256: sha256("before-implicit-thinking-reset"),
    appliedAt: "2026-07-10T14:04:00.000Z",
  };
  await fixture.store.writeState(priorState);
  fixture.events.length = 0;
  fixture.live.addModel("acme", "candidate-model", "candidate-key");
  fixture.live.resetThinkingOnModelChange = true;
  const candidateText = [
    "{",
    '  "defaultProvider": "acme",',
    '  "defaultModel": "candidate-model",',
    '  "nonLiveSetting": "implicit-thinking-reset-candidate",',
    `  "credential": "${SECRET_SENTINEL}"`,
    "}",
    "",
  ].join("\n");
  const candidate = createSnapshot(fixture.resolved, candidateText);
  assert.deepEqual(candidate.liveTarget, {
    provider: "acme",
    modelId: "candidate-model",
  });
  fixture.store.failStateWrite = new Error("state persistence failure");

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(caught.message.includes(SECRET_SENTINEL), false);
  assert.equal(caught.message.includes("implicit-thinking-reset-candidate"), false);
  assert.equal(caught.message.includes("original-full-config"), false);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.deepEqual(await fixture.store.readState(), priorState);
  const recoveries = await fixture.store.listRecovery();
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]?.text, fixture.originalText);
  const stateWrite = fixture.events.indexOf("state-write");
  const rollbackDisk = fixture.events.indexOf("rollback-disk");
  assert.ok(stateWrite > fixture.events.indexOf("active-replace"));
  assert.ok(stateWrite > fixture.events.indexOf("live-set-model:candidate-model"));
  assert.ok(rollbackDisk > stateWrite);
  assert.ok(fixture.events.indexOf("live-set-model:old-model") > rollbackDisk);
  assert.equal(
    fixture.events.includes("live-set-thinking:high"),
    false,
    "the candidate has no explicit thinking level to apply",
  );
  assert.equal(
    fixture.live.thinkingLevel,
    "minimal",
    "rollback must restore the prior thinking level that setModel reset implicitly",
  );
});

test("restores a named recovery only after preflight, appends a recovery of the current active config, and reports no named profile state", async (t) => {
  const fixture = await temporaryFixture(t);
  const namedRecoverySnapshot = fixture.candidate("recovery-model", "ultra", "recovery-source");
  const namedRecovery = await fixture.store.writeRecovery(namedRecoverySnapshot);
  fixture.events.length = 0;

  const result = await transaction(fixture).apply(namedRecoverySnapshot, {
    recoveryId: namedRecovery.id,
  } satisfies ApplySource);

  assert.deepEqual(fixture.events.slice(0, 4), [
    "preflight-auth",
    "recovery-read",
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

interface RawDependencyFailureCase {
  readonly name: string;
  readonly echoedSource: "candidate" | "active";
  readonly expectedLocation: RegExp;
  readonly configure: (
    fixture: Fixture,
    rawError: string,
  ) => TransactionOverrides;
}

for (const failureCase of [
  {
    name: "the candidate adapter parser echoes source text",
    echoedSource: "candidate",
    expectedLocation: /candidate.*(configuration|snapshot)|(configuration|snapshot).*candidate/i,
    configure: (fixture, rawError) => ({
      adapter: {
        ...fixture.resolved.adapter,
        parse: () => {
          throw new Error(rawError);
        },
      },
    }),
  },
  {
    name: "the current-model getter echoes active source text",
    echoedSource: "active",
    expectedLocation: /(current|prior).*model|model.*(current|prior)/i,
    configure: (fixture, rawError) => ({
      liveRuntime: liveRuntimeWith(fixture, {
        getCurrentModel: () => {
          throw new Error(rawError);
        },
      }),
    }),
  },
  {
    name: "the thinking getter echoes active source text",
    echoedSource: "active",
    expectedLocation: /(current|prior).*thinking|thinking.*(current|prior)/i,
    configure: (fixture, rawError) => ({
      liveRuntime: liveRuntimeWith(fixture, {
        getThinkingLevel: () => {
          throw new Error(rawError);
        },
      }),
    }),
  },
  {
    name: "the active-mode reader echoes active source text",
    echoedSource: "active",
    expectedLocation: /active.*(mode|permission)|(mode|permission).*active/i,
    configure: (_fixture, rawError) => ({
      readFileMode: async () => {
        throw new Error(rawError);
      },
    }),
  },
  {
    name: "model resolution echoes candidate source text",
    echoedSource: "candidate",
    expectedLocation: /(resolve|resolution).*model|model.*(resolve|resolution)/i,
    configure: (fixture, rawError) => ({
      liveRuntime: liveRuntimeWith(fixture, {
        resolveModel: () => {
          throw new Error(rawError);
        },
      }),
    }),
  },
  {
    name: "model authentication echoes candidate source text",
    echoedSource: "candidate",
    expectedLocation: /auth/i,
    configure: (fixture, rawError) => ({
      liveRuntime: liveRuntimeWith(fixture, {
        getApiKey: async () => {
          throw new Error(rawError);
        },
      }),
    }),
  },
] satisfies readonly RawDependencyFailureCase[]) {
  test(`maps a raw dependency failure to a static location when ${failureCase.name}`, async (t) => {
    const fixture = await temporaryFixture(t);
    const candidate = fixture.candidate(
      "redaction-candidate",
      "high",
      "redaction-candidate-source",
    );
    const echoedText =
      failureCase.echoedSource === "candidate"
        ? candidate.text
        : fixture.originalText;
    const rawMarker = `RAW_${failureCase.name.replaceAll(" ", "_")}`;

    await assertStaticLocationRejection(
      () =>
        transaction(fixture, failureCase.configure(fixture, `${rawMarker}: ${echoedText}`)).apply(
          candidate,
          { profileName: "redaction-profile" },
        ),
      rawMarker,
      failureCase.expectedLocation,
      [candidate.text, fixture.originalText],
    );

    await assertNoPersistentTransactionEffects(fixture);
  });
}

test("compensates an active replacement that commits before throwing with a second exact disk write", async (t) => {
  const fixture = await temporaryFixture(t);
  const priorState: AppliedState = {
    schemaVersion: 1,
    profileName: "before-uncertain-replacement",
    appliedSha256: sha256("before-uncertain-replacement"),
    appliedAt: "2026-07-10T14:05:00.000Z",
  };
  await fixture.store.writeState(priorState);
  fixture.events.length = 0;
  const candidate = fixture.candidate();
  fixture.writer.primaryFailureAfterWrite = new Error(
    `interrupted active replacement: ${candidate.text}`,
  );

  await assertRedactedRejection(() =>
    transaction(fixture).apply(candidate, { profileName: "candidate-profile" }),
  );

  assert.equal(fixture.writer.calls, 2, "rollback must issue a second active-file write");
  assert.deepEqual(fixture.events, [
    "preflight-auth",
    "recovery-write",
    "active-replace",
    "rollback-disk",
  ]);
  await assertExactActiveFile(fixture);
  assert.deepEqual(await fixture.store.readState(), priorState);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  const recoveries = await fixture.store.listRecovery();
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]?.text, fixture.originalText);
});

test("restores the prior applied state when its candidate replacement commits before throwing", async (t) => {
  const fixture = await temporaryFixture(
    t,
    (root, events) => new CommitThenThrowStateStore(root, events),
  );
  const committingStore = fixture.store as CommitThenThrowStateStore;
  const priorState: AppliedState = {
    schemaVersion: 1,
    profileName: "before-state-replacement",
    appliedSha256: sha256("before-state-replacement"),
    appliedAt: "2026-07-10T14:06:00.000Z",
  };
  await fixture.store.writeState(priorState);
  fixture.events.length = 0;
  committingStore.failAfterStateWrite = new Error("state writer failed after commit");
  const candidate = fixture.candidate();

  await assertRedactedRejection(() =>
    transaction(fixture).apply(candidate, { profileName: "candidate-profile" }),
  );

  await assertExactActiveFile(fixture);
  assert.deepEqual(
    await fixture.store.readState(),
    priorState,
    "the prior applied state must survive an uncertain candidate replacement",
  );
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal((await fixture.store.listRecovery()).length, 1);
});

test("removes a candidate applied state that commits before throwing when no prior state existed", async (t) => {
  const fixture = await temporaryFixture(
    t,
    (root, events) => new CommitThenThrowStateStore(root, events),
  );
  const committingStore = fixture.store as CommitThenThrowStateStore;
  committingStore.failAfterStateWrite = new Error("state writer failed after commit");
  const candidate = fixture.candidate();

  await assertRedactedRejection(() =>
    transaction(fixture).apply(candidate, { profileName: "candidate-profile" }),
  );

  await assertExactActiveFile(fixture);
  assert.equal(
    await fixture.store.readState(),
    undefined,
    "the candidate state must be removed when an initially absent state replacement is uncertain",
  );
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal((await fixture.store.listRecovery()).length, 1);
});

test("rolls disk and live state back when setModel rejects after mutating the candidate model", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidate = fixture.candidate();
  const runtime = liveRuntimeWith(fixture, {
    setModel: async (model) => {
      await fixture.live.setModel(model);
      return model === fixture.oldModel;
    },
  });

  let caught: unknown;
  try {
    await transaction(fixture, { liveRuntime: runtime }).apply(candidate, {
      profileName: "candidate-profile",
    });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(caught.primaryFailure, MODEL_UPDATE_AFTER_POSSIBLE_MUTATION);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
  assert.equal((await fixture.store.listRecovery()).length, 1);
  assert.deepEqual(fixture.events, [
    "preflight-auth",
    "recovery-write",
    "active-replace",
    "live-set-model:candidate-model",
    "rollback-disk",
    "live-set-model:old-model",
  ]);
});

for (const priorLiveCase of [
  {
    name: "no prior model is available",
    removePrior: (fixture: Fixture) => {
      fixture.live.currentModel = undefined;
    },
    expectedFailure: "No prior live model was available to restore.",
    assertResidual: (fixture: Fixture) => {
      assert.equal(fixture.live.currentModel?.modelId, "candidate-model");
      assert.equal(fixture.live.thinkingLevel, "minimal");
    },
  },
  {
    name: "no prior thinking level is available",
    removePrior: (fixture: Fixture) => {
      fixture.live.thinkingLevel = undefined;
    },
    expectedFailure: "No prior thinking level was available to restore.",
    assertResidual: (fixture: Fixture) => {
      assert.equal(fixture.live.currentModel, fixture.oldModel);
      assert.equal(fixture.live.thinkingLevel, "high");
    },
  },
]) {
  test(`reports explicit residual live rollback when ${priorLiveCase.name}`, async (t) => {
    const fixture = await temporaryFixture(t);
    priorLiveCase.removePrior(fixture);
    fixture.store.failStateWrite = new Error("state persistence failure");
    const candidate = fixture.candidate();

    let caught: unknown;
    try {
      await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof ProfileApplyError);
    assert.match(caught.primaryFailure, /state persistence failure/i);
    assert.ok(caught.liveRollbackFailures.includes(priorLiveCase.expectedFailure));
    await assertExactActiveFile(fixture);
    priorLiveCase.assertResidual(fixture);
    assert.equal((await fixture.store.listRecovery()).length, 1);
  });
}

test("reports a failed prior-thinking restoration separately while retaining the recovery", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidate = fixture.candidate();
  fixture.store.failStateWrite = new Error("state persistence failure");
  fixture.live.failSetThinking = (level) =>
    level === "minimal"
      ? new Error(`prior thinking restoration failure: ${fixture.originalText}`)
      : undefined;

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.match(caught.primaryFailure, /state persistence failure/i);
  assert.deepEqual(caught.liveRollbackFailures, [THINKING_ROLLBACK_FAILURE]);
  assert.equal(caught.message.includes(SECRET_SENTINEL), false);
  await assertExactActiveFile(fixture);
  const recovery = (await fixture.store.listRecovery())[0];
  assert.ok(recovery);
  assert.equal(caught.recoveryPath, recovery.path);
});

test("rejects a missing named recovery before creating recovery, replacing disk, mutating live state, or writing state", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidate = fixture.candidate();

  await assert.rejects(
    () =>
      transaction(fixture).apply(candidate, {
        recoveryId: "missing-recovery-source",
      }),
    /recovery.*(missing|source|snapshot)|(?:missing|source|snapshot).*recovery/i,
  );

  await assertNoPersistentTransactionEffects(fixture);
  assert.deepEqual(fixture.events, ["preflight-auth", "recovery-read"]);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
});

test("rejects a candidate that does not match its named recovery before any transaction writes", async (t) => {
  const fixture = await temporaryFixture(t);
  const namedRecoverySnapshot = fixture.candidate(
    "named-recovery-model",
    "low",
    "named-recovery-source",
  );
  const namedRecovery = await fixture.store.writeRecovery(namedRecoverySnapshot);
  fixture.events.length = 0;
  const mismatchedCandidate = fixture.candidate(
    "different-candidate-model",
    "high",
    "mismatched-recovery-candidate",
  );

  await assert.rejects(
    () =>
      transaction(fixture).apply(mismatchedCandidate, {
        recoveryId: namedRecovery.id,
      }),
    /recovery.*(match|snapshot|source)|(match|snapshot|source).*recovery/i,
  );
  assert.deepEqual(fixture.events, ["preflight-auth", "recovery-read"]);

  await assertExactActiveFile(fixture);
  assert.deepEqual(
    (await fixture.store.listRecovery()).map((entry) => entry.id),
    [namedRecovery.id],
  );
  assert.equal(await fixture.store.readState(), undefined);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(fixture.events.includes("recovery-write"), false);
  assert.equal(fixture.events.includes("active-replace"), false);
  assert.equal(fixture.events.includes("state-write"), false);
});

test("redacts successful authentication credentials and candidate model secrets from later primary live failures", async (t) => {
  const fixture = await temporaryFixture(t);
  const apiKey = "TASK4_SUCCESSFUL_AUTH_API_KEY_MUST_NOT_LEAK";
  const candidateModelSecret = "TASK4_CANDIDATE_MODEL_CREDENTIAL_MUST_NOT_LEAK";
  const candidate = fixture.candidate();
  fixture.live.addModel("acme", "candidate-model", apiKey, candidateModelSecret);
  fixture.live.failSetModel = (model) =>
    model.modelId === "candidate-model"
      ? new Error(
          `candidate model activation failed for ${apiKey}; credential ${model.providerCredential}`,
        )
      : undefined;

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(caught.primaryFailure, MODEL_UPDATE_AFTER_POSSIBLE_MUTATION);
  for (const privateValue of [
    apiKey,
    candidateModelSecret,
    candidate.text,
    fixture.originalText,
  ]) {
    assert.equal(
      caught.primaryFailure.includes(privateValue),
      false,
      "the primary failure must redact credentials, model secrets, and configuration source",
    );
    assert.equal(
      caught.message.includes(privateValue),
      false,
      "the public failure message must redact credentials, model secrets, and configuration source",
    );
  }
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
  const [recovery] = await fixture.store.listRecovery();
  assert.ok(recovery);
  assert.equal(caught.recoveryPath, recovery.path);
});
test("redacts an entire API key when a candidate model value prefixes it in a post-auth live error", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidateModelValue = "overlap-prefix";
  const apiKey = `${candidateModelValue}-UNIQUE_API_SECRET`;
  const candidate = fixture.candidate(candidateModelValue);
  fixture.live.addModel("acme", candidateModelValue, apiKey);
  fixture.live.failSetModel = (model) =>
    model.modelId === candidateModelValue
      ? new Error(`candidate model activation failed for ${apiKey}`)
      : undefined;

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(caught.primaryFailure, MODEL_UPDATE_AFTER_POSSIBLE_MUTATION);
  for (const secretFragment of [apiKey, "UNIQUE_API_SECRET"]) {
    assert.equal(
      caught.primaryFailure.includes(secretFragment),
      false,
      "the primary failure must remove the complete overlapping API key",
    );
    assert.equal(
      caught.message.includes(secretFragment),
      false,
      "the public failure message must remove the complete overlapping API key",
    );
  }
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
  const [recovery] = await fixture.store.listRecovery();
  assert.ok(recovery);
  assert.equal(caught.recoveryPath, recovery.path);
  const rollbackDisk = fixture.events.indexOf("rollback-disk");
  assert.ok(rollbackDisk > fixture.events.indexOf(`live-set-model:${candidateModelValue}`));
  assert.ok(fixture.events.indexOf("live-set-model:old-model") > rollbackDisk);
  assert.equal(fixture.events.includes("live-set-thinking:high"), false);
});

test("redacts successful authentication credentials and prior model secrets from failed live rollback", async (t) => {
  const fixture = await temporaryFixture(
    t,
    (root, events) => new CommitThenThrowStateStore(root, events),
  );
  const committingStore = fixture.store as CommitThenThrowStateStore;
  const apiKey = "TASK4_ROLLBACK_AUTH_API_KEY_MUST_NOT_LEAK";
  const priorModelSecret = "TASK4_PRIOR_MODEL_CREDENTIAL_MUST_NOT_LEAK";
  const priorModel = fixture.live.addModel(
    "acme",
    "old-model",
    "old-key",
    priorModelSecret,
  );
  fixture.live.currentModel = priorModel;
  const candidate = fixture.candidate();
  fixture.live.addModel("acme", "candidate-model", apiKey);
  const priorState: AppliedState = {
    schemaVersion: 1,
    profileName: "before-live-rollback-redaction",
    appliedSha256: sha256("before-live-rollback-redaction"),
    appliedAt: "2026-07-10T14:07:00.000Z",
  };
  await fixture.store.writeState(priorState);
  fixture.events.length = 0;
  committingStore.failAfterStateWrite = new Error("candidate state persistence failed after commit");
  fixture.live.failSetModel = (model) =>
    model === priorModel
      ? new Error(
          `prior model restoration failed for ${apiKey}; credential ${model.providerCredential}`,
        )
      : undefined;

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.match(
    caught.primaryFailure,
    /applied-state persistence failure after possible mutation/i,
  );
  assert.equal(
    caught.primaryFailure.includes("prior model restoration failed"),
    false,
    "the primary failure must remain distinct from rollback failures",
  );
  assert.deepEqual(caught.liveRollbackFailures, [MODEL_ROLLBACK_FAILURE]);
  for (const privateValue of [apiKey, priorModelSecret]) {
    assert.equal(
      caught.liveRollbackFailures.every((failure) => !failure.includes(privateValue)),
      true,
      "live rollback failures must redact successful authentication credentials and prior model secrets",
    );
    assert.equal(
      caught.message.includes(privateValue),
      false,
      "the public failure message must redact successful authentication credentials and prior model secrets",
    );
  }
  await assertExactActiveFile(fixture);
  assert.deepEqual(await fixture.store.readState(), priorState);
  assert.equal(fixture.live.currentModel, priorModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  const [recovery] = await fixture.store.listRecovery();
  assert.ok(recovery);
  assert.equal(caught.recoveryPath, recovery.path);
});

test("reports a sanitized state rollback failure separately after an uncertain state commit", async (t) => {
  const fixture = await temporaryFixture(
    t,
    (root, events) => new CommitThenThrowStateStore(root, events),
  );
  const committingStore = fixture.store as CommitThenThrowStateStore;
  const apiKey = "TASK4_STATE_ROLLBACK_AUTH_API_KEY_MUST_NOT_LEAK";
  const stateSentinel = "TASK4_STATE_ROLLBACK_SENTINEL_MUST_NOT_LEAK";
  const candidate = fixture.candidate();
  fixture.live.addModel("acme", "candidate-model", apiKey);
  const priorState: AppliedState = {
    schemaVersion: 1,
    profileName: "before-state-rollback-failure",
    appliedSha256: sha256("before-state-rollback-failure"),
    appliedAt: "2026-07-10T14:08:00.000Z",
  };
  await fixture.store.writeState(priorState);
  fixture.events.length = 0;
  committingStore.failAfterStateWrite = new Error(
    `candidate state write failed after commit: ${apiKey} ${stateSentinel}`,
  );
  committingStore.failRollbackStateWrite = new Error(
    `state compensation write failed: ${apiKey} ${stateSentinel}`,
  );

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.match(
    caught.primaryFailure,
    /applied-state persistence failure after possible mutation/i,
  );
  assert.equal(
    caught.primaryFailure.includes("state compensation write failed"),
    false,
    "the original state-write failure must remain the primary failure",
  );
  assert.ok(caught.stateRollbackFailure);
  assert.match(caught.stateRollbackFailure, /applied-state rollback failed/i);
  for (const privateValue of [apiKey, stateSentinel]) {
    assert.equal(
      caught.primaryFailure.includes(privateValue),
      false,
      "the primary failure must redact state-write secrets",
    );
    assert.equal(
      caught.stateRollbackFailure.includes(privateValue),
      false,
      "the state rollback failure must redact state-write secrets",
    );
    assert.equal(
      caught.message.includes(privateValue),
      false,
      "the public failure message must redact state-write secrets",
    );
  }
  assert.equal(caught.diskRollbackFailure, undefined);
  assert.deepEqual(caught.liveRollbackFailures, []);
  await assertExactActiveFile(fixture);
  assert.deepEqual(await fixture.store.readState(), priorState);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  const [recovery] = await fixture.store.listRecovery();
  assert.ok(recovery);
  assert.equal(caught.recoveryPath, recovery.path);
});

test("uses a fixed stage after a cyclic candidate model fails live update", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidateSecret = "TASK4_CYCLIC_CANDIDATE_LEAF_SECRET_MUST_NOT_LEAK";
  const candidate = fixture.candidate();
  const candidateModel = fixture.live.addModel("acme", "candidate-model", "candidate-key");
  const cycle: { readonly secret: string; self?: unknown } = { secret: candidateSecret };
  cycle.self = cycle;
  Object.defineProperty(candidateModel, "hostileCycle", {
    enumerable: true,
    value: cycle,
  });
  fixture.live.failSetModel = (model) =>
    model === candidateModel
      ? new Error(`candidate cycle live update failed: ${candidateSecret}`)
      : undefined;

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(caught.primaryFailure, MODEL_UPDATE_AFTER_POSSIBLE_MUTATION);
  assertNoSecretsInProfileApplyError(caught, [candidateSecret]);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
});

test("does not invoke a candidate model accessor before a fixed thinking-update failure", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidateSecret = "TASK4_ACCESSOR_CANDIDATE_SECRET_MUST_NOT_LEAK";
  const candidate = fixture.candidate();
  const candidateModel = fixture.live.addModel("acme", "candidate-model", "candidate-key");
  let accessorCalls = 0;
  Object.defineProperty(candidateModel, "hostileCredential", {
    enumerable: true,
    get() {
      accessorCalls += 1;
      throw new Error("candidate model accessors must not be invoked for error sanitization");
    },
  });
  fixture.live.failSetThinking = (level) =>
    level === "high"
      ? new Error(`candidate thinking update failed: ${candidateSecret}`)
      : undefined;

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(accessorCalls, 0, "model accessors must not run while handling transaction errors");
  assertNoSecretsInProfileApplyError(caught, [candidateSecret]);
  assert.equal(caught.primaryFailure, THINKING_UPDATE_AFTER_POSSIBLE_MUTATION);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
});

test("does not inspect an ownKeys-trapping candidate model before a fixed model-update failure", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidateSecret = "TASK4_OWN_KEYS_CANDIDATE_SECRET_MUST_NOT_LEAK";
  const candidate = fixture.candidate();
  const candidateTarget: LiveModel = {
    provider: "acme",
    modelId: "candidate-model",
    name: "candidate-model",
  };
  let ownKeysCalls = 0;
  const candidateModel = new Proxy(candidateTarget, {
    ownKeys() {
      ownKeysCalls += 1;
      throw new Error("candidate model ownKeys trap must not run for error sanitization");
    },
  });
  const runtime = liveRuntimeWith(fixture, {
    resolveModel: (provider, modelId) =>
      provider === "acme" && modelId === "candidate-model"
        ? candidateModel
        : fixture.live.resolveModel(provider, modelId),
    getApiKey: async (model) =>
      model === candidateModel ? "candidate-key" : fixture.live.getApiKey(model),
    setModel: async (model) => {
      fixture.live.currentModel = model;
      if (model === candidateModel) {
        throw new Error(`candidate model update failed: ${candidateSecret}`);
      }
      return true;
    },
  });

  let caught: unknown;
  try {
    await transaction(fixture, { liveRuntime: runtime }).apply(candidate, {
      profileName: "candidate-profile",
    });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(ownKeysCalls, 0, "model error sanitization must not enumerate candidate-model keys");
  assert.equal(caught.primaryFailure, MODEL_UPDATE_AFTER_POSSIBLE_MUTATION);
  assertNoSecretsInProfileApplyError(caught, [candidateSecret]);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
});

test("completes a deeply acyclic candidate model failure without leaking its leaf secret", async (t) => {
  const fixture = await temporaryFixture(t);
  const candidateSecret = "TASK4_DEEP_CANDIDATE_LEAF_SECRET_MUST_NOT_LEAK";
  const candidate = fixture.candidate();
  const candidateModel = fixture.live.addModel("acme", "candidate-model", "candidate-key");
  let chain: { next?: unknown; secret?: string } = { secret: candidateSecret };
  for (let depth = 0; depth < 20_000; depth += 1) {
    chain = { next: chain };
  }
  Object.defineProperty(candidateModel, "deepMetadata", {
    enumerable: true,
    value: chain,
  });
  fixture.live.failSetModel = (model) =>
    model === candidateModel
      ? new Error(`deep candidate model update failed: ${candidateSecret}`)
      : undefined;

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assertNoSecretsInProfileApplyError(caught, [candidateSecret]);
  assert.equal(caught.primaryFailure, MODEL_UPDATE_AFTER_POSSIBLE_MUTATION);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
});

test("does not inspect a descriptor-trapping prior model before a fixed model-rollback failure", async (t) => {
  const fixture = await temporaryFixture(t);
  const priorSecret = "TASK4_DESCRIPTOR_PRIOR_SECRET_MUST_NOT_LEAK";
  const priorTarget: LiveModel = {
    provider: "acme",
    modelId: "old-model",
    name: "old-model",
  };
  Object.defineProperty(priorTarget, "privateMetadata", {
    enumerable: true,
    value: { secret: priorSecret },
  });
  let descriptorCalls = 0;
  const priorModel = new Proxy(priorTarget, {
    getOwnPropertyDescriptor() {
      descriptorCalls += 1;
      throw new Error("prior model descriptor trap must not run for error sanitization");
    },
  });
  fixture.live.currentModel = priorModel;
  fixture.store.failStateWrite = new Error("state persistence failed");
  const candidate = fixture.candidate();
  const runtime = liveRuntimeWith(fixture, {
    setModel: async (model) => {
      fixture.live.currentModel = model;
      if (model === priorModel) {
        throw new Error(`prior model rollback failed: ${priorSecret}`);
      }
      return true;
    },
  });

  let caught: unknown;
  try {
    await transaction(fixture, { liveRuntime: runtime }).apply(candidate, {
      profileName: "candidate-profile",
    });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(descriptorCalls, 0, "model error sanitization must not inspect prior-model descriptors");
  assert.equal(caught.primaryFailure, STATE_PERSISTENCE_AFTER_POSSIBLE_MUTATION);
  assert.deepEqual(caught.liveRollbackFailures, [MODEL_ROLLBACK_FAILURE]);
  assertNoSecretsInProfileApplyError(caught, [priorSecret]);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, priorModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
});

test("does not invoke a prior model accessor before a fixed thinking-rollback failure", async (t) => {
  const fixture = await temporaryFixture(t);
  const priorSecret = "TASK4_ACCESSOR_PRIOR_SECRET_MUST_NOT_LEAK";
  const priorModel: LiveModel = {
    provider: "acme",
    modelId: "old-model",
    name: "old-model",
  };
  let accessorCalls = 0;
  Object.defineProperty(priorModel, "hostileCredential", {
    enumerable: true,
    get() {
      accessorCalls += 1;
      throw new Error("prior model accessors must not be invoked for error sanitization");
    },
  });
  fixture.live.currentModel = priorModel;
  fixture.store.failStateWrite = new Error("state persistence failed");
  fixture.live.failSetThinking = (level) =>
    level === "minimal"
      ? new Error(`prior thinking rollback failed: ${priorSecret}`)
      : undefined;
  const candidate = fixture.candidate();

  let caught: unknown;
  try {
    await transaction(fixture).apply(candidate, { profileName: "candidate-profile" });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assert.equal(accessorCalls, 0, "model accessors must not run while handling rollback errors");
  assert.equal(caught.primaryFailure, STATE_PERSISTENCE_AFTER_POSSIBLE_MUTATION);
  assertNoSecretsInProfileApplyError(caught, [priorSecret]);
  assert.deepEqual(caught.liveRollbackFailures, [THINKING_ROLLBACK_FAILURE]);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, priorModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
});

test("uses a fixed thinking-inspection stage when rollback cannot read the current level", async (t) => {
  const fixture = await temporaryFixture(t);
  const primarySecret = "TASK4_THINKING_INSPECTION_PRIMARY_SECRET_MUST_NOT_LEAK";
  const inspectionSecret = "TASK4_THINKING_INSPECTION_SECRET_MUST_NOT_LEAK";
  const candidate = fixture.candidate();
  let capturedPriorThinking = false;
  fixture.live.failSetModel = (model) =>
    model.modelId === "candidate-model"
      ? new Error(`candidate model update failed: ${primarySecret}`)
      : undefined;
  const runtime = liveRuntimeWith(fixture, {
    getThinkingLevel: () => {
      if (!capturedPriorThinking) {
        capturedPriorThinking = true;
        return "minimal";
      }
      throw new Error(`rollback thinking inspection failed: ${inspectionSecret}`);
    },
  });

  let caught: unknown;
  try {
    await transaction(fixture, { liveRuntime: runtime }).apply(candidate, {
      profileName: "candidate-profile",
    });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof ProfileApplyError);
  assertNoSecretsInProfileApplyError(caught, [primarySecret, inspectionSecret]);
  assert.equal(caught.primaryFailure, MODEL_UPDATE_AFTER_POSSIBLE_MUTATION);
  assert.deepEqual(caught.liveRollbackFailures, [THINKING_INSPECTION_ROLLBACK_FAILURE]);
  await assertExactActiveFile(fixture);
  assert.equal(fixture.live.currentModel, fixture.oldModel);
  assert.equal(fixture.live.thinkingLevel, "minimal");
  assert.equal(await fixture.store.readState(), undefined);
});
