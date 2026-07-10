export type RuntimeKind = "pi" | "omp";

export interface LiveTarget {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
}

export interface ConfigSnapshot {
  runtime: RuntimeKind;
  fileName: "settings.json" | "config.yml" | "config.yaml";
  text: string;
  sha256: string;
  liveTarget?: LiveTarget;
}

export interface ProfileMetadata {
  schemaVersion: 1;
  name: string;
  storageName: string;
  runtime: RuntimeKind;
  fileName: ConfigSnapshot["fileName"];
  createdAt: string;
  updatedAt: string;
  sha256: string;
  capturedLiveTarget?: LiveTarget;
}

export interface StoredProfile {
  metadata: ProfileMetadata;
  text: string;
  path: string;
}

export interface RecoveryEntry extends StoredProfile {
  id: string;
}

export interface AppliedState {
  schemaVersion: 1;
  profileName?: string;
  appliedSha256: string;
  appliedAt: string;
}

export interface ApplyResult {
  runtime: RuntimeKind;
  activePath: string;
  liveTarget: LiveTarget;
  recoveryId: string;
  appliedSha256: string;
  restartRequired: true;
}
