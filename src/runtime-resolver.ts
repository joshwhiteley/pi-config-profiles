import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { OMP_ADAPTER, PI_ADAPTER } from "./adapters.js";
import type { ConfigAdapter } from "./adapters.js";
import type { ConfigSnapshot, RuntimeKind } from "./types.js";

export interface ResolvedRuntime {
  kind: RuntimeKind;
  agentDir: string;
  configPath: string;
  fileName: ConfigSnapshot["fileName"];
  adapter: ConfigAdapter;
}

interface RuntimeCandidate {
  kind: RuntimeKind;
  fileName: ConfigSnapshot["fileName"];
  adapter: ConfigAdapter;
}

const candidates: readonly RuntimeCandidate[] = [
  { kind: "pi", fileName: "settings.json", adapter: PI_ADAPTER },
  { kind: "omp", fileName: "config.yml", adapter: OMP_ADAPTER },
  { kind: "omp", fileName: "config.yaml", adapter: OMP_ADAPTER },
];

async function isRegularFileEntry(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return false;
    }
    throw error;
  }
}

export async function resolveRuntime(agentDir: string): Promise<ResolvedRuntime> {
  const inspected = candidates.map((candidate) => ({
    ...candidate,
    configPath: join(agentDir, candidate.fileName),
  }));

  let matches: typeof inspected;
  try {
    const presence = await Promise.all(
      inspected.map(({ configPath }) => isRegularFileEntry(configPath)),
    );
    matches = inspected.filter((_, index) => presence[index]);
  } catch {
    throw new Error(
      `Unable to inspect supported configuration paths: ${inspected.map(({ configPath }) => configPath).join(", ")}`,
    );
  }

  if (matches.length === 0) {
    throw new Error(
      `No supported configuration found. Inspected paths: ${inspected.map(({ configPath }) => configPath).join(", ")}`,
    );
  }
  if (matches.length !== 1) {
    throw new Error(
      `Ambiguous runtime configuration. Found multiple supported paths: ${matches.map(({ configPath }) => configPath).join(", ")}`,
    );
  }

  const match = matches[0];
  if (match === undefined) {
    throw new Error("Runtime resolution failed without a configuration match.");
  }
  return {
    kind: match.kind,
    agentDir,
    configPath: match.configPath,
    fileName: match.fileName,
    adapter: match.adapter,
  };
}
