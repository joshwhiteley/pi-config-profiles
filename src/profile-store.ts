import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { atomicWriteFile } from "./atomic-write.js";
import type {
  AppliedState,
  ConfigSnapshot,
  LiveTarget,
  ProfileMetadata,
  RecoveryEntry,
  RuntimeKind,
  StoredProfile,
} from "./types.js";

const privateDirectoryMode = 0o700;
const privateFileMode = 0o600;
const profileNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const recoveryIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const reservedProfileNames = new Set([
  "delete",
  "edit",
  "help",
  "list",
  "path",
  "restore",
  "save",
  "status",
  "update",
]);

type AtomicWriter = typeof atomicWriteFile;
type JsonRecord = Record<string, unknown>;

class StoredProfileIntegrityError extends Error {}

export function validateProfileName(name: string): string {
  if (!profileNamePattern.test(name)) {
    throw new Error(
      "Invalid profile name: use 1-64 letters, numbers, dots, underscores, or hyphens, starting with a letter or number",
    );
  }
  if (reservedProfileNames.has(name.toLowerCase())) {
    throw new Error(`Reserved profile name: ${name}`);
  }
  return name;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRuntimeKind(value: unknown): value is RuntimeKind {
  return value === "pi" || value === "omp";
}

function isConfigFileName(value: unknown): value is ConfigSnapshot["fileName"] {
  return value === "settings.json" || value === "config.yml" || value === "config.yaml";
}

function isRuntimeFileName(
  runtime: RuntimeKind,
  fileName: ConfigSnapshot["fileName"],
): boolean {
  return runtime === "pi"
    ? fileName === "settings.json"
    : fileName === "config.yml" || fileName === "config.yaml";
}

function cloneLiveTarget(target: LiveTarget): LiveTarget {
  return {
    provider: target.provider,
    modelId: target.modelId,
    ...(target.thinkingLevel === undefined ? {} : { thinkingLevel: target.thinkingLevel }),
  };
}

function parseLiveTarget(value: unknown): LiveTarget | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    typeof value.provider !== "string" ||
    typeof value.modelId !== "string" ||
    (value.thinkingLevel !== undefined && typeof value.thinkingLevel !== "string")
  ) {
    throw new Error("Invalid captured live target in profile metadata");
  }
  return {
    provider: value.provider,
    modelId: value.modelId,
    ...(value.thinkingLevel === undefined ? {} : { thinkingLevel: value.thinkingLevel }),
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function jsonLine(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function parseJson(text: string, description: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${description}`);
  }
}

function errorHasCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function combineErrors(primary: unknown, cleanup: unknown): AggregateError {
  const message = primary instanceof Error ? primary.message : "Profile storage operation failed";
  return new AggregateError([primary, cleanup], message, { cause: primary });
}

export class ProfileStore {
  private readonly resolvedRoot: string;
  private trustedRootRealPath: string | undefined;

  constructor(
    readonly root: string,
    private readonly runtime: RuntimeKind,
    private readonly now: () => Date = () => new Date(),
    private readonly writeAtomic: AtomicWriter = atomicWriteFile,
  ) {
    this.resolvedRoot = resolve(root);
  }

  async initialize(): Promise<void> {
    await this.ensurePrivateDirectory(this.insideRoot(), true);
    this.trustedRootRealPath = await this.assertManagedDirectory(this.insideRoot());
    await this.ensurePrivateDirectory(this.insideRoot("profiles"));
    await this.ensurePrivateDirectory(this.insideRoot("recovery"));
  }

  async save(name: string, snapshot: ConfigSnapshot): Promise<StoredProfile> {
    const storageName = validateProfileName(name);
    this.assertSnapshot(snapshot);
    const profilesDirectory = this.insideRoot("profiles");
    await this.assertManagedDirectory(profilesDirectory);
    const profileDirectory = this.insideRoot("profiles", storageName);
    try {
      await mkdir(profileDirectory, { mode: privateDirectoryMode });
    } catch (error) {
      if (errorHasCode(error, "EEXIST")) {
        throw new Error(`Profile already exists: ${name}`);
      }
      throw error;
    }

    try {
      await this.makeDirectoryPrivate(profileDirectory);
      const timestamp = this.now().toISOString();
      const metadata = this.createMetadata(name, storageName, snapshot, timestamp, timestamp);
      const configPath = this.insideRoot("profiles", storageName, snapshot.fileName);
      await this.writePrivateFile(configPath, snapshot.text);
      await this.writeMetadata(profileDirectory, metadata);
      return { metadata, text: snapshot.text, path: configPath };
    } catch (error) {
      try {
        await this.removeManagedDirectory(profileDirectory, true);
      } catch (cleanupError) {
        throw combineErrors(error, cleanupError);
      }
      throw error;
    }
  }

  async update(name: string, snapshot: ConfigSnapshot): Promise<StoredProfile> {
    const storageName = validateProfileName(name);
    this.assertSnapshot(snapshot);
    const existing = await this.read(storageName);
    const profileDirectory = this.insideRoot("profiles", storageName);
    const configPath = this.insideRoot("profiles", storageName, snapshot.fileName);
    const metadata = this.createMetadata(
      existing.metadata.name,
      storageName,
      snapshot,
      existing.metadata.createdAt,
      this.now().toISOString(),
    );
    let configReplaced = false;

    try {
      await this.writePrivateFile(configPath, snapshot.text);
      configReplaced = true;
      await this.writeMetadata(profileDirectory, metadata);
    } catch (error) {
      if (configReplaced) {
        try {
          if (configPath === existing.path) {
            await this.writePrivateFile(existing.path, existing.text);
          } else {
            await this.removeManagedFile(configPath, true);
          }
        } catch (cleanupError) {
          throw combineErrors(error, cleanupError);
        }
      }
      throw error;
    }

    if (configPath !== existing.path) {
      await this.removeManagedFile(existing.path, true);
    }
    return { metadata, text: snapshot.text, path: configPath };
  }

  async read(name: string): Promise<StoredProfile> {
    const storageName = validateProfileName(name);
    return this.readStored(this.insideRoot("profiles", storageName), storageName);
  }

  async list(): Promise<ProfileMetadata[]> {
    const profilesDirectory = await this.assertManagedDirectory(
      this.insideRoot("profiles"),
    );
    const entries = await readdir(profilesDirectory, { withFileTypes: true });
    const profiles: ProfileMetadata[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const storageName = validateProfileName(entry.name);
      const profileDirectory = this.insideRoot("profiles", storageName);
      await this.assertPrivateDirectory(profileDirectory);
      const metadata = await this.readMetadata(profileDirectory, storageName);
      if (metadata.runtime === this.runtime) {
        profiles.push(metadata);
      }
    }

    profiles.sort((left, right) => left.name.localeCompare(right.name));
    return profiles;
  }

  async remove(name: string): Promise<void> {
    const storageName = validateProfileName(name);
    await this.read(storageName);
    await this.removeManagedDirectory(
      this.insideRoot("profiles", storageName),
      false,
    );
  }

  async writeRecovery(snapshot: ConfigSnapshot): Promise<RecoveryEntry> {
    this.assertSnapshot(snapshot);
    const id = this.createRecoveryId();
    const recoveryDirectory = this.insideRoot("recovery", id);
    await this.assertManagedDirectory(this.insideRoot("recovery"));
    await mkdir(recoveryDirectory, { mode: privateDirectoryMode });

    try {
      await this.makeDirectoryPrivate(recoveryDirectory);
      const timestamp = this.now().toISOString();
      const metadata = this.createMetadata(id, id, snapshot, timestamp, timestamp);
      const configPath = this.insideRoot("recovery", id, snapshot.fileName);
      await this.writePrivateFile(configPath, snapshot.text);
      await this.writeMetadata(recoveryDirectory, metadata);
      return { id, metadata, text: snapshot.text, path: configPath };
    } catch (error) {
      try {
        await this.removeManagedDirectory(recoveryDirectory, true);
      } catch (cleanupError) {
        throw combineErrors(error, cleanupError);
      }
      throw error;
    }
  }

  async listRecovery(): Promise<RecoveryEntry[]> {
    const recoveryDirectory = await this.assertManagedDirectory(
      this.insideRoot("recovery"),
    );
    const entries = await readdir(recoveryDirectory, { withFileTypes: true });
    const recoveries: RecoveryEntry[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      this.validateRecoveryId(entry.name);
      const entryDirectory = this.insideRoot("recovery", entry.name);
      await this.assertPrivateDirectory(entryDirectory);
      const metadata = await this.readMetadata(entryDirectory, entry.name);
      if (metadata.runtime !== this.runtime) continue;
      const stored = await this.readStoredWithMetadata(
        entryDirectory,
        entry.name,
        metadata,
      );
      recoveries.push({ id: entry.name, ...stored });
    }

    recoveries.sort((left, right) => left.id.localeCompare(right.id));
    return recoveries;
  }

  async readRecovery(id: string): Promise<RecoveryEntry> {
    this.validateRecoveryId(id);
    const stored = await this.readStored(this.insideRoot("recovery", id), id);
    return { id, ...stored };
  }

  async readState(): Promise<AppliedState | undefined> {
    const statePath = this.insideRoot("state.json");
    let text: string;
    try {
      text = await this.readPrivateText(statePath, "state file");
    } catch (error) {
      if (errorHasCode(error, "ENOENT")) return undefined;
      throw error;
    }

    const parsed = parseJson(text, statePath);
    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.appliedSha256 !== "string" ||
      !sha256Pattern.test(parsed.appliedSha256) ||
      typeof parsed.appliedAt !== "string" ||
      (parsed.profileName !== undefined && typeof parsed.profileName !== "string")
    ) {
      throw new Error(`Invalid applied state: ${statePath}`);
    }

    const profileName = parsed.profileName;
    if (typeof profileName === "string") validateProfileName(profileName);
    return {
      schemaVersion: 1,
      ...(typeof profileName === "string" ? { profileName } : {}),
      appliedSha256: parsed.appliedSha256,
      appliedAt: parsed.appliedAt,
    };
  }

  async writeState(state: AppliedState): Promise<void> {
    if (
      state.schemaVersion !== 1 ||
      !sha256Pattern.test(state.appliedSha256) ||
      typeof state.appliedAt !== "string"
    ) {
      throw new Error("Invalid applied state");
    }
    if (state.profileName !== undefined) validateProfileName(state.profileName);

    const persistedState: AppliedState = {
      schemaVersion: 1,
      ...(state.profileName === undefined ? {} : { profileName: state.profileName }),
      appliedSha256: state.appliedSha256,
      appliedAt: state.appliedAt,
    };
    await this.writePrivateFile(this.insideRoot("state.json"), jsonLine(persistedState));
  }

  async clearState(): Promise<void> {
    await this.removeManagedFile(this.insideRoot("state.json"), true);
  }

  async matchActiveHash(activeSha256: string): Promise<string | undefined> {
    for (const metadata of await this.list()) {
      if (metadata.sha256 !== activeSha256) continue;
      try {
        const stored = await this.read(metadata.storageName);
        return stored.metadata.name;
      } catch (error) {
        if (error instanceof StoredProfileIntegrityError) continue;
        throw error;
      }
    }
    return undefined;
  }

  private insideRoot(...parts: string[]): string {
    const candidate = resolve(this.resolvedRoot, ...parts);
    const relation = relative(this.resolvedRoot, candidate);
    if (
      relation !== "" &&
      relation !== ".." &&
      !relation.startsWith(`..${sep}`) &&
      !isAbsolute(relation)
    ) {
      return candidate;
    }
    if (relation === "") return candidate;
    throw new Error("Resolved storage path escapes the profile root");
  }

  private async ensurePrivateDirectory(path: string, recursive = false): Promise<void> {
    if (path !== this.resolvedRoot) {
      await this.assertManagedDirectory(dirname(path));
    }

    try {
      const information = await lstat(path);
      if (information.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link for managed directory: ${path}`);
      }
      if (!information.isDirectory()) {
        throw new Error(`Managed directory path is not a directory: ${path}`);
      }
    } catch (error) {
      if (!errorHasCode(error, "ENOENT")) throw error;
      await mkdir(path, { recursive, mode: privateDirectoryMode });
    }

    await this.makeDirectoryPrivate(path);
  }

  private async makeDirectoryPrivate(path: string): Promise<void> {
    const safePath = await this.assertManagedDirectory(path);
    if (process.platform === "win32") return;

    let handle: FileHandle | undefined;
    try {
      handle = await open(
        safePath,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      const information = await handle.stat();
      if (!information.isDirectory()) {
        throw new Error(`Managed directory path is not a directory: ${path}`);
      }
      await handle.chmod(privateDirectoryMode);
    } catch (error) {
      if (errorHasCode(error, "ELOOP")) {
        throw new Error(`Refusing symbolic link for managed directory: ${path}`);
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  private async assertManagedDirectory(path: string): Promise<string> {
    const lexicalPath = this.insideRoot(path);
    const rootRealPath = await this.assertTrustedRoot();
    const relation = relative(this.resolvedRoot, lexicalPath);
    let ancestor = this.resolvedRoot;

    if (relation !== "") {
      for (const component of relation.split(sep)) {
        ancestor = resolve(ancestor, component);
        const information = await lstat(ancestor);
        if (information.isSymbolicLink()) {
          throw new Error(`Refusing symbolic link for managed directory: ${ancestor}`);
        }
        if (!information.isDirectory()) {
          throw new Error(`Managed directory path is not a directory: ${ancestor}`);
        }
      }
    }

    const actualPath = await realpath(lexicalPath);
    const actualRelation = relative(rootRealPath, actualPath);
    if (
      actualRelation !== "" &&
      (actualRelation === ".." ||
        actualRelation.startsWith(`..${sep}`) ||
        isAbsolute(actualRelation))
    ) {
      throw new Error(`Managed directory escapes the profile root: ${path}`);
    }
    return actualPath;
  }

  private async assertTrustedRoot(): Promise<string> {
    const information = await lstat(this.resolvedRoot);
    if (information.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link for profile store root: ${this.resolvedRoot}`);
    }
    if (!information.isDirectory()) {
      throw new Error(`Profile store root is not a directory: ${this.resolvedRoot}`);
    }

    const actualPath = await realpath(this.resolvedRoot);
    if (
      this.trustedRootRealPath !== undefined &&
      actualPath !== this.trustedRootRealPath
    ) {
      throw new Error(`Profile store root changed after initialization: ${this.resolvedRoot}`);
    }
    return actualPath;
  }

  private assertSnapshot(snapshot: ConfigSnapshot): void {
    if (snapshot.runtime !== this.runtime) {
      throw new Error(
        `Snapshot runtime ${snapshot.runtime} does not match store runtime ${this.runtime}`,
      );
    }
    if (!isRuntimeFileName(snapshot.runtime, snapshot.fileName)) {
      throw new Error(`Invalid config file for ${snapshot.runtime} runtime`);
    }
    if (sha256(snapshot.text) !== snapshot.sha256) {
      throw new Error("Snapshot SHA-256 does not match its config text");
    }
  }

  private createMetadata(
    name: string,
    storageName: string,
    snapshot: ConfigSnapshot,
    createdAt: string,
    updatedAt: string,
  ): ProfileMetadata {
    return {
      schemaVersion: 1,
      name,
      storageName,
      runtime: snapshot.runtime,
      fileName: snapshot.fileName,
      createdAt,
      updatedAt,
      sha256: snapshot.sha256,
      ...(snapshot.liveTarget === undefined
        ? {}
        : { capturedLiveTarget: cloneLiveTarget(snapshot.liveTarget) }),
    };
  }

  private async writePrivateFile(path: string, content: string | Uint8Array): Promise<void> {
    await this.assertManagedDirectory(dirname(path));
    await this.writeAtomic(path, content, {
      mode: privateFileMode,
      fsync: true,
    });
  }

  private async writeMetadata(directory: string, metadata: ProfileMetadata): Promise<void> {
    const metadataPath = this.insideRoot(directory, "metadata.json");
    await this.writePrivateFile(metadataPath, jsonLine(metadata));
  }

  private async readStored(directory: string, storageName: string): Promise<StoredProfile> {
    await this.assertPrivateDirectory(directory);
    const metadata = await this.readMetadata(directory, storageName);
    return this.readStoredWithMetadata(directory, storageName, metadata);
  }

  private async readStoredWithMetadata(
    directory: string,
    storageName: string,
    metadata: ProfileMetadata,
  ): Promise<StoredProfile> {
    if (metadata.runtime !== this.runtime) {
      throw new Error(
        `Stored profile runtime ${metadata.runtime} does not match store runtime ${this.runtime}`,
      );
    }
    const configPath = this.insideRoot(directory, metadata.fileName);
    const text = await this.readPrivateText(configPath, "profile config");
    if (sha256(text) !== metadata.sha256) {
      throw new StoredProfileIntegrityError(
        `Stored profile hash does not match metadata: ${storageName}`,
      );
    }
    return { metadata, text, path: configPath };
  }

  private async readMetadata(
    directory: string,
    expectedStorageName: string,
  ): Promise<ProfileMetadata> {
    const metadataPath = this.insideRoot(directory, "metadata.json");
    const parsed = parseJson(
      await this.readPrivateText(metadataPath, "profile metadata"),
      metadataPath,
    );
    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.name !== "string" ||
      typeof parsed.storageName !== "string" ||
      parsed.storageName !== expectedStorageName ||
      !isRuntimeKind(parsed.runtime) ||
      !isConfigFileName(parsed.fileName) ||
      !isRuntimeFileName(parsed.runtime, parsed.fileName) ||
      typeof parsed.createdAt !== "string" ||
      typeof parsed.updatedAt !== "string" ||
      typeof parsed.sha256 !== "string" ||
      !sha256Pattern.test(parsed.sha256)
    ) {
      throw new Error(`Invalid profile metadata: ${metadataPath}`);
    }

    try {
      validateProfileName(parsed.name);
    } catch {
      throw new Error(`Invalid profile metadata identity: ${metadataPath}`);
    }
    if (parsed.name !== expectedStorageName) {
      throw new Error(`Profile metadata identity does not match storage: ${metadataPath}`);
    }

    const capturedLiveTarget = parseLiveTarget(parsed.capturedLiveTarget);
    return {
      schemaVersion: 1,
      name: parsed.name,
      storageName: parsed.storageName,
      runtime: parsed.runtime,
      fileName: parsed.fileName,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      sha256: parsed.sha256,
      ...(capturedLiveTarget === undefined ? {} : { capturedLiveTarget }),
    };
  }

  private async readPrivateText(path: string, label: string): Promise<string> {
    const safeParent = await this.assertManagedDirectory(dirname(path));
    const safePath = resolve(safeParent, basename(path));
    const information = await lstat(safePath);
    if (!information.isFile() || information.isSymbolicLink()) {
      throw new Error(`Invalid ${label}: expected a regular file (non-symbolic) at ${path}`);
    }

    let handle: FileHandle | undefined;
    try {
      const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
      handle = await open(safePath, constants.O_RDONLY | noFollow);
      const openedInformation = await handle.stat();
      if (!openedInformation.isFile()) {
        throw new Error(`Invalid ${label}: expected a regular file at ${path}`);
      }
      return await handle.readFile({ encoding: "utf8" });
    } catch (error) {
      if (errorHasCode(error, "ELOOP")) {
        throw new Error(`Invalid ${label}: refusing symbolic link at ${path}`);
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  private async assertPrivateDirectory(path: string): Promise<void> {
    await this.assertManagedDirectory(path);
  }

  private async removeManagedDirectory(path: string, force: boolean): Promise<void> {
    let safePath: string;
    try {
      safePath = await this.assertManagedDirectory(path);
    } catch (error) {
      if (force && errorHasCode(error, "ENOENT")) return;
      throw error;
    }

    await this.assertManagedDirectory(dirname(path));
    const information = await lstat(safePath);
    if (!information.isDirectory() || information.isSymbolicLink()) {
      throw new Error(`Refusing to remove invalid managed directory: ${path}`);
    }
    await rm(safePath, { recursive: true, force });
  }

  private async removeManagedFile(path: string, force: boolean): Promise<void> {
    const safeParent = await this.assertManagedDirectory(dirname(path));
    const safePath = resolve(safeParent, basename(path));
    let information: Stats;
    try {
      information = await lstat(safePath);
    } catch (error) {
      if (force && errorHasCode(error, "ENOENT")) return;
      throw error;
    }
    if (!information.isFile() || information.isSymbolicLink()) {
      throw new Error(
        `Refusing to remove invalid managed file: expected a regular file (non-symbolic) at ${path}`,
      );
    }

    await this.assertManagedDirectory(dirname(path));
    await rm(safePath, { force });
  }

  private createRecoveryId(): string {
    const timestamp = this.now().toISOString().replaceAll(":", "-").replaceAll(".", "-");
    return `${timestamp}-${randomUUID()}`;
  }

  private validateRecoveryId(id: string): void {
    if (!recoveryIdPattern.test(id)) {
      throw new Error(`Invalid recovery ID: ${id}`);
    }
  }
}
