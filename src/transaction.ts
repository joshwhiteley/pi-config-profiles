import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { AtomicWriteOptions } from "./atomic-write.js";
import type { ConfigAdapter, ParsedConfig } from "./adapters.js";
import { validateProfileName, type ProfileStore } from "./profile-store.js";
import type { ResolvedRuntime } from "./runtime-resolver.js";
import type {
  AppliedState,
  ApplyResult,
  ConfigSnapshot,
  LiveTarget,
  RecoveryEntry,
} from "./types.js";

export type { ApplyResult } from "./types.js";

export interface LiveRuntime<ModelT> {
  resolveModel(provider: string, modelId: string): ModelT | undefined;
  getApiKey(model: ModelT): Promise<string | undefined>;
  getCurrentModel(): ModelT | undefined;
  getThinkingLevel(): string | undefined;
  setModel(model: ModelT): Promise<boolean>;
  setThinkingLevel(level: string): void;
}


interface ApplySource {
  profileName?: string;
  recoveryId?: string;
}

type AtomicWriter = (
  targetPath: string,
  content: string | Uint8Array,
  options?: AtomicWriteOptions,
) => Promise<void>;

interface ProfileTransactionDependencies<ModelT> {
  resolved: ResolvedRuntime;
  adapter: ConfigAdapter;
  store: ProfileStore;
  liveRuntime: LiveRuntime<ModelT>;
  activePath: string;
  readFileMode(path: string): Promise<number>;
  atomicWrite: AtomicWriter;
}

interface ApplyFailure {
  primary: string;
  recoveryPath?: string;
  diskRollback?: string;
  liveRollback?: readonly string[];
  stateRollback?: string;
}

export class ProfileApplyError extends Error {
  readonly primaryFailure: string;
  readonly recoveryPath: string | undefined;
  readonly diskRollbackFailure: string | undefined;
  readonly liveRollbackFailures: readonly string[];
  readonly stateRollbackFailure: string | undefined;

  constructor(failure: ApplyFailure) {
    const parts = [`Profile apply failed. Primary failure: ${failure.primary}`];
    if (failure.diskRollback !== undefined) {
      parts.push(`Disk rollback failure: ${failure.diskRollback}`);
    }
    if (failure.stateRollback !== undefined) {
      parts.push(`State rollback failure: ${failure.stateRollback}`);
    }
    for (const liveFailure of failure.liveRollback ?? []) {
      parts.push(`Live rollback failure: ${liveFailure}`);
    }
    if (failure.recoveryPath !== undefined) {
      parts.push(`Recovery retained at: ${failure.recoveryPath}`);
    }
    super(parts.join(" "));
    this.name = "ProfileApplyError";
    this.primaryFailure = failure.primary;
    this.recoveryPath = failure.recoveryPath;
    this.diskRollbackFailure = failure.diskRollback;
    this.stateRollbackFailure = failure.stateRollback;
    this.liveRollbackFailures = failure.liveRollback ?? [];
  }
}

export class ProfileTransaction<ModelT> {
  constructor(private readonly dependencies: ProfileTransactionDependencies<ModelT>) {}

  async apply(candidate: ConfigSnapshot, source: ApplySource): Promise<ApplyResult> {
    const redactions = new Set<string>();
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      typeof candidate.text === "string"
    ) {
      redactions.add(candidate.text);
    }

    try {
      this.validateSource(source);
      this.assertCandidateSnapshot(candidate);
    } catch (error) {
      throw this.applyError(error, redactions);
    }

    let parsedCandidate: ParsedConfig;
    try {
      parsedCandidate = this.dependencies.adapter.parse(candidate.text);
    } catch {
      throw this.applyError(
        new Error("Candidate configuration could not be parsed."),
        redactions,
      );
    }
    collectConfigStringValues(parsedCandidate, redactions);

    let liveTarget: LiveTarget;
    try {
      liveTarget = this.deriveTarget(parsedCandidate, candidate.liveTarget);
    } catch {
      throw this.applyError(
        new Error("Candidate live target derivation failed."),
        redactions,
      );
    }

    let candidateModel: ModelT;
    try {
      candidateModel = this.resolveModel(liveTarget);
    } catch {
      throw this.applyError(new Error("Model resolution failed."), redactions);
    }

    let apiKey: string | undefined;
    try {
      apiKey = await this.dependencies.liveRuntime.getApiKey(candidateModel);
    } catch {
      throw this.applyError(new Error("Model authentication failed."), redactions);
    }
    const normalizedApiKey = apiKey?.trim();
    if (apiKey === undefined || normalizedApiKey === undefined || normalizedApiKey.length === 0) {
      throw this.applyError(
        new Error("The selected model is not authenticated."),
        redactions,
      );
    }
    redactions.add(apiKey);
    redactions.add(normalizedApiKey);

    if (source.recoveryId !== undefined) {
      let namedRecovery: RecoveryEntry;
      try {
        namedRecovery = await this.dependencies.store.readRecovery(source.recoveryId);
      } catch {
        throw this.applyError(
          new Error("Named recovery source is missing or invalid."),
          redactions,
        );
      }
      if (
        namedRecovery.metadata.runtime !== candidate.runtime ||
        namedRecovery.metadata.fileName !== candidate.fileName ||
        namedRecovery.metadata.sha256 !== candidate.sha256 ||
        namedRecovery.text !== candidate.text
      ) {
        throw this.applyError(
          new Error("Candidate snapshot does not match the named recovery source."),
          redactions,
        );
      }
    }

    let originalBytes: Buffer;
    let originalText: string;
    try {
      originalBytes = await readFile(this.dependencies.activePath);
      originalText = originalBytes.toString("utf8");
    } catch {
      throw this.applyError(
        new Error("Active configuration could not be read."),
        redactions,
      );
    }
    redactions.add(originalText);
    try {
      collectConfigStringValues(this.dependencies.adapter.parse(originalText), redactions);
    } catch {
      // The exact active source is still recoverable even when it cannot be parsed.
    }

    let originalMode: number;
    try {
      originalMode = await this.dependencies.readFileMode(this.dependencies.activePath);
    } catch {
      throw this.applyError(new Error("Active file mode could not be read."), redactions);
    }

    let previousModel: ModelT | undefined;
    try {
      previousModel = this.dependencies.liveRuntime.getCurrentModel();
    } catch {
      throw this.applyError(new Error("Current live model could not be read."), redactions);
    }

    let previousThinkingLevel: string | undefined;
    try {
      previousThinkingLevel = this.dependencies.liveRuntime.getThinkingLevel();
    } catch {
      throw this.applyError(
        new Error("Current thinking level could not be read."),
        redactions,
      );
    }

    let previousState: AppliedState | undefined;
    try {
      previousState = await this.dependencies.store.readState();
    } catch {
      throw this.applyError(new Error("Applied state could not be read."), redactions);
    }

    let recovery: RecoveryEntry;
    try {
      recovery = await this.dependencies.store.writeRecovery({
        runtime: this.dependencies.resolved.kind,
        fileName: this.dependencies.resolved.fileName,
        text: originalText,
        sha256: sha256(originalBytes),
      });
    } catch (error) {
      throw this.applyError(error, redactions);
    }

    try {
      await this.dependencies.atomicWrite(this.dependencies.activePath, candidate.text, {
        mode: originalMode,
        fsync: true,
      });
    } catch (error) {
      const diskRollback = await this.rollbackDisk(originalBytes, originalMode, redactions);
      throw this.applyError(error, redactions, recovery.path, diskRollback);
    }

    let modelMutationAttempted = false;
    let thinkingMutationAttempted = false;
    let stateMutationAttempted = false;
    let primaryFailure = "Live model update failed after possible mutation.";
    try {
      modelMutationAttempted = true;
      if (!(await this.dependencies.liveRuntime.setModel(candidateModel))) {
        throw new Error("The live runtime rejected the selected model.");
      }
      if (liveTarget.thinkingLevel !== undefined) {
        primaryFailure = "Live thinking update failed after possible mutation.";
        thinkingMutationAttempted = true;
        this.dependencies.liveRuntime.setThinkingLevel(liveTarget.thinkingLevel);
      }

      const state: AppliedState = {
        schemaVersion: 1,
        ...(source.profileName === undefined ? {} : { profileName: source.profileName }),
        appliedSha256: candidate.sha256,
        appliedAt: new Date().toISOString(),
      };
      primaryFailure = "Applied-state persistence failure after possible mutation.";
      stateMutationAttempted = true;
      await this.dependencies.store.writeState(state);
    } catch {
      const diskRollback = await this.rollbackDisk(originalBytes, originalMode, redactions);
      const liveRollback = await this.rollbackLive(
        previousModel,
        previousThinkingLevel,
        modelMutationAttempted,
        thinkingMutationAttempted,
      );
      const stateRollback = stateMutationAttempted
        ? await this.rollbackState(previousState)
        : undefined;
      const fixedPrimaryFailure = new Error(primaryFailure);
      throw this.applyError(
        fixedPrimaryFailure,
        redactions,
        recovery.path,
        diskRollback,
        liveRollback,
        stateRollback,
      );
    }

    return {
      runtime: this.dependencies.resolved.kind,
      activePath: this.dependencies.activePath,
      liveTarget,
      recoveryId: recovery.id,
      appliedSha256: candidate.sha256,
      restartRequired: true,
    };
  }

  private validateSource(source: ApplySource): void {
    if (source.profileName !== undefined && source.recoveryId !== undefined) {
      throw new Error("An apply source cannot be both a profile and a recovery.");
    }
    if (source.profileName !== undefined) {
      validateProfileName(source.profileName);
    }
    if (
      source.recoveryId !== undefined &&
      (typeof source.recoveryId !== "string" || source.recoveryId.trim().length === 0)
    ) {
      throw new Error("Invalid recovery source.");
    }
  }

  private assertCandidateSnapshot(candidate: ConfigSnapshot): void {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      candidate.runtime !== this.dependencies.resolved.kind ||
      candidate.fileName !== this.dependencies.resolved.fileName ||
      typeof candidate.text !== "string" ||
      typeof candidate.sha256 !== "string" ||
      candidate.sha256 !== sha256(candidate.text)
    ) {
      throw new Error("Invalid profile snapshot.");
    }
  }

  private deriveTarget(parsed: ParsedConfig, captured?: LiveTarget): LiveTarget {
    const target = this.dependencies.adapter.deriveLiveTarget(parsed, captured);
    if (
      typeof target.provider !== "string" ||
      target.provider.trim().length === 0 ||
      typeof target.modelId !== "string" ||
      target.modelId.trim().length === 0 ||
      (target.thinkingLevel !== undefined &&
        (typeof target.thinkingLevel !== "string" || target.thinkingLevel.trim().length === 0))
    ) {
      throw new Error("Configuration does not provide a valid live target.");
    }
    return {
      provider: target.provider,
      modelId: target.modelId,
      ...(target.thinkingLevel === undefined ? {} : { thinkingLevel: target.thinkingLevel }),
    };
  }

  private resolveModel(target: LiveTarget): ModelT {
    const model = this.dependencies.liveRuntime.resolveModel(target.provider, target.modelId);
    if (model === undefined) {
      throw new Error("The selected model is unavailable.");
    }
    return model;
  }

  private async rollbackDisk(
    originalBytes: Buffer,
    originalMode: number,
    redactions: ReadonlySet<string>,
  ): Promise<string | undefined> {
    try {
      await this.dependencies.atomicWrite(this.dependencies.activePath, originalBytes, {
        mode: originalMode,
        fsync: true,
      });
      return undefined;
    } catch (error) {
      return describeError(error, redactions);
    }
  }

  private async rollbackLive(
    previousModel: ModelT | undefined,
    previousThinkingLevel: string | undefined,
    modelMutationAttempted: boolean,
    thinkingMutationAttempted: boolean,
  ): Promise<string[]> {
    const failures: string[] = [];
    if (modelMutationAttempted) {
      if (previousModel === undefined) {
        failures.push("No prior live model was available to restore.");
      } else {
        try {
          if (!(await this.dependencies.liveRuntime.setModel(previousModel))) {
            throw new Error("The live runtime rejected the prior model.");
          }
        } catch {
          failures.push("Live model rollback failed.");
        }
      }
    }

    if (modelMutationAttempted || thinkingMutationAttempted) {
      if (previousThinkingLevel === undefined) {
        failures.push("No prior thinking level was available to restore.");
      } else {
        let shouldRestoreThinking = thinkingMutationAttempted;
        if (!shouldRestoreThinking) {
          try {
            shouldRestoreThinking =
              this.dependencies.liveRuntime.getThinkingLevel() !== previousThinkingLevel;
          } catch {
            failures.push("Current thinking level could not be read during rollback.");
            shouldRestoreThinking = true;
          }
        }
        if (shouldRestoreThinking) {
          try {
            this.dependencies.liveRuntime.setThinkingLevel(previousThinkingLevel);
          } catch {
            failures.push("Live thinking rollback failed.");
          }
        }
      }
    }
    return failures;
  }

  private async rollbackState(
    previousState: AppliedState | undefined,
  ): Promise<string | undefined> {
    try {
      if (previousState === undefined) {
        await this.dependencies.store.clearState();
      } else {
        await this.dependencies.store.writeState(previousState);
      }
      return undefined;
    } catch {
      return "Applied-state rollback failed.";
    }
  }

  private applyError(
    primary: unknown,
    redactions: ReadonlySet<string>,
    recoveryPath?: string,
    diskRollback?: string,
    liveRollback?: readonly string[],
    stateRollback?: string,
  ): ProfileApplyError {
    return new ProfileApplyError({
      primary: describeError(primary, redactions),
      ...(recoveryPath === undefined ? {} : { recoveryPath }),
      ...(diskRollback === undefined ? {} : { diskRollback }),
      ...(liveRollback === undefined || liveRollback.length === 0 ? {} : { liveRollback }),
      ...(stateRollback === undefined ? {} : { stateRollback }),
    });
  }
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}


function collectConfigStringValues(value: unknown, output: Set<string>): void {
  const pending = [value];
  const seen = new WeakSet<object>();

  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (current.length > 0) output.add(current);
      continue;
    }
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);

    let keys: PropertyKey[];
    try {
      keys = Reflect.ownKeys(current);
    } catch {
      continue;
    }
    for (const key of keys) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(current, key);
      } catch {
        continue;
      }
      if (descriptor !== undefined && Object.hasOwn(descriptor, "value")) {
        pending.push(descriptor.value);
      }
    }
  }
}

function describeError(error: unknown, redactions: ReadonlySet<string>): string {
  let message = error instanceof Error ? error.message : "Unknown failure";
  for (const redaction of [...redactions].sort((left, right) => right.length - left.length)) {
    message = message.replaceAll(redaction, "[redacted]");
  }
  return message.replaceAll("\r", " ").replaceAll("\n", " ");
}
