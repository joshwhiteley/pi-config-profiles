import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { AtomicWriteOptions } from "./atomic-write.js";
import type { ConfigAdapter, ParsedConfig } from "./adapters.js";
import { validateProfileName, type ProfileStore } from "./profile-store.js";
import type { ResolvedRuntime } from "./runtime-resolver.js";
import type {
  AppliedState,
  ConfigSnapshot,
  LiveTarget,
  RuntimeKind,
} from "./types.js";

export interface LiveRuntime<ModelT> {
  resolveModel(provider: string, modelId: string): ModelT | undefined;
  getApiKey(model: ModelT): Promise<string | undefined>;
  getCurrentModel(): ModelT | undefined;
  getThinkingLevel(): string | undefined;
  setModel(model: ModelT): Promise<boolean>;
  setThinkingLevel(level: string): void;
}

export interface ApplyResult {
  runtime: RuntimeKind;
  activePath: string;
  liveTarget: LiveTarget;
  recoveryId: string;
  appliedSha256: string;
  restartRequired: true;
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
}

export class ProfileApplyError extends Error {
  readonly primaryFailure: string;
  readonly recoveryPath: string | undefined;
  readonly diskRollbackFailure: string | undefined;
  readonly liveRollbackFailures: readonly string[];

  constructor(failure: ApplyFailure) {
    const parts = [`Profile apply failed. Primary failure: ${failure.primary}`];
    if (failure.diskRollback !== undefined) {
      parts.push(`Disk rollback failure: ${failure.diskRollback}`);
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
    this.liveRollbackFailures = failure.liveRollback ?? [];
  }
}

export class ProfileTransaction<ModelT> {
  constructor(private readonly dependencies: ProfileTransactionDependencies<ModelT>) {}

  async apply(candidate: ConfigSnapshot, source: ApplySource): Promise<ApplyResult> {
    const redactions = new Set<string>();
    let parsedCandidate: ParsedConfig;
    let liveTarget: LiveTarget;
    let candidateModel: ModelT;

    try {
      this.validateSource(source);
      parsedCandidate = this.validateCandidate(candidate);
      collectStringValues(parsedCandidate, redactions);
      redactions.add(candidate.text);
      liveTarget = this.deriveTarget(parsedCandidate, candidate.liveTarget);
      candidateModel = this.resolveModel(liveTarget);
      const apiKey = await this.dependencies.liveRuntime.getApiKey(candidateModel);
      if (apiKey === undefined || apiKey.trim().length === 0) {
        throw new Error("The selected model is not authenticated.");
      }
    } catch (error) {
      throw this.applyError(error, redactions);
    }

    const previousModel = this.dependencies.liveRuntime.getCurrentModel();
    const previousThinkingLevel = this.dependencies.liveRuntime.getThinkingLevel();

    let originalBytes: Buffer;
    let originalText: string;
    let originalMode: number;
    try {
      originalBytes = await readFile(this.dependencies.activePath);
      originalText = originalBytes.toString("utf8");
      originalMode = await this.dependencies.readFileMode(this.dependencies.activePath);
      redactions.add(originalText);
      try {
        collectStringValues(this.dependencies.adapter.parse(originalText), redactions);
      } catch {
        // The exact active source is still recoverable even when it cannot be parsed.
      }
    } catch (error) {
      throw this.applyError(error, redactions);
    }

    let recovery: Awaited<ReturnType<ProfileStore["writeRecovery"]>>;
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
    try {
      modelMutationAttempted = true;
      if (!(await this.dependencies.liveRuntime.setModel(candidateModel))) {
        throw new Error("The live runtime rejected the selected model.");
      }
      if (liveTarget.thinkingLevel !== undefined) {
        thinkingMutationAttempted = true;
        this.dependencies.liveRuntime.setThinkingLevel(liveTarget.thinkingLevel);
      }

      const state: AppliedState = {
        schemaVersion: 1,
        ...(source.profileName === undefined ? {} : { profileName: source.profileName }),
        appliedSha256: candidate.sha256,
        appliedAt: new Date().toISOString(),
      };
      await this.dependencies.store.writeState(state);
    } catch (error) {
      const diskRollback = await this.rollbackDisk(originalBytes, originalMode, redactions);
      const liveRollback = await this.rollbackLive(
        previousModel,
        previousThinkingLevel,
        modelMutationAttempted,
        thinkingMutationAttempted,
        redactions,
      );
      throw this.applyError(error, redactions, recovery.path, diskRollback, liveRollback);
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

  private validateCandidate(candidate: ConfigSnapshot): ParsedConfig {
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
    return this.dependencies.adapter.parse(candidate.text);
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
    redactions: ReadonlySet<string>,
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
        } catch (error) {
          failures.push(describeError(error, redactions));
        }
      }
    }
    if (thinkingMutationAttempted) {
      if (previousThinkingLevel === undefined) {
        failures.push("No prior thinking level was available to restore.");
      } else {
        try {
          this.dependencies.liveRuntime.setThinkingLevel(previousThinkingLevel);
        } catch (error) {
          failures.push(describeError(error, redactions));
        }
      }
    }
    return failures;
  }

  private applyError(
    primary: unknown,
    redactions: ReadonlySet<string>,
    recoveryPath?: string,
    diskRollback?: string,
    liveRollback?: readonly string[],
  ): ProfileApplyError {
    return new ProfileApplyError({
      primary: describeError(primary, redactions),
      ...(recoveryPath === undefined ? {} : { recoveryPath }),
      ...(diskRollback === undefined ? {} : { diskRollback }),
      ...(liveRollback === undefined || liveRollback.length === 0 ? {} : { liveRollback }),
    });
  }
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function collectStringValues(value: unknown, output: Set<string>, seen = new WeakSet<object>()): void {
  if (typeof value === "string") {
    if (value.length > 0) output.add(value);
    return;
  }
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  for (const nested of Array.isArray(value) ? value : Object.values(value)) {
    collectStringValues(nested, output, seen);
  }
}

function describeError(error: unknown, redactions: ReadonlySet<string>): string {
  let message = error instanceof Error ? error.message : "Unknown failure";
  for (const redaction of redactions) {
    message = message.replaceAll(redaction, "[redacted]");
  }
  return message.replaceAll("\r", " ").replaceAll("\n", " ");
}
