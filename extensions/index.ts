import { stat } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "./public-api.js";

import { atomicWriteFile } from "../src/atomic-write.js";
import {
  ModelConfigService,
  parseModelConfigArgs,
} from "../src/command-service.js";
import type {
  CommandUi,
  ModelConfigCommand,
  ModelConfigCommandContext,
} from "../src/command-service.js";
import { ProfileStore } from "../src/profile-store.js";
import { resolveRuntime } from "../src/runtime-resolver.js";
import type { ResolvedRuntime } from "../src/runtime-resolver.js";
import { ProfileTransaction } from "../src/transaction.js";
import type { LiveRuntime } from "../src/transaction.js";

type RuntimeModel = {
  provider: string;
  id: string;
};

type RequestAuth =
  | { ok: true; apiKey?: string }
  | { ok: false; error: string };

interface PublicModelRegistry {
  find(provider: string, modelId: string): RuntimeModel | undefined;
  getApiKey?(model: RuntimeModel): Promise<string | undefined>;
  getApiKeyAndHeaders?(model: RuntimeModel): Promise<RequestAuth>;
  getApiKeyForProvider?(provider: string): Promise<string | undefined>;
}

interface PublicCommandContext {
  ui: {
    select(title: string, options: string[]): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
    editor(title: string, prefill?: string): Promise<string | undefined>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
  hasUI: boolean;
  model: RuntimeModel | undefined;
  modelRegistry: PublicModelRegistry;
}

interface PublicExtensionApi {
  registerCommand(
    name: string,
    options: {
      description: string;
      getArgumentCompletions(
        prefix: string,
      ): Array<{ value: string; label: string }> | null;
      handler(args: string, context: PublicCommandContext): Promise<void>;
    },
  ): void;
  setModel(model: RuntimeModel): Promise<boolean>;
  getThinkingLevel(): string;
  setThinkingLevel(level: string): void;
}


interface PreparedService {
  resolved: ResolvedRuntime;
  store: ProfileStore;
}

type Preparation =
  | { ok: true; service: PreparedService }
  | { ok: false; message: string };

const profileCommands = new Set(["save", "update", "edit", "delete", "path"]);
const rootCompletions = [
  "save",
  "update",
  "edit",
  "delete",
  "list",
  "status",
  "restore",
  "path",
  "help",
];
const thinkingLevels = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const restartGuidance =
  "Restart Pi/OMP before relying on other changed settings.";

export default function modelConfigExtension(pi: PublicExtensionApi): void {
  const preparation = prepareService(getAgentDir());
  let cachedProfileNames: string[] = [];
  let commandQueue: Promise<void> = Promise.resolve();

  void preparation.then((prepared) => {
    if (!prepared.ok) return;
    void prepared.service.store
      .list()
      .then((profiles) => {
        cachedProfileNames = profiles.map(({ name }) => name);
      })
      .catch(() => undefined);
  });

  pi.registerCommand("model-config", {
    description: "Save, edit, apply, and recover Pi/OMP config profiles",
    getArgumentCompletions(prefix) {
      return buildCompletions(prefix, cachedProfileNames);
    },
    handler: (args, context) => {
      const invocation = commandQueue.then(async () => {
        let command: ModelConfigCommand;
        try {
          command = parseModelConfigArgs(args);
        } catch {
          context.ui.notify(
            "Invalid /model-config arguments. Use /model-config help for usage.",
            "error",
          );
          return;
        }

        const prepared = await preparation;
        if (!prepared.ok) {
          context.ui.notify(prepared.message, "error");
          return;
        }

        const { resolved, store } = prepared.service;
        const transaction = new ProfileTransaction<RuntimeModel>({
          resolved,
          adapter: resolved.adapter,
          store,
          liveRuntime: adaptLiveRuntime(pi, context),
          activePath: resolved.configPath,
          readFileMode: async (path) => (await stat(path)).mode & 0o777,
          atomicWrite: atomicWriteFile,
        });
        const service = new ModelConfigService({ resolved, store, transaction });
        await service.execute(command, adaptCommandContext(context, command));

        try {
          cachedProfileNames = await service.listProfileNames();
        } catch {
          // Completion refresh is best-effort and must not replace command output.
        }
      });
      commandQueue = invocation.catch(() => undefined);
      return invocation;
    },
  });
}

async function prepareService(agentDir: string): Promise<Preparation> {
  try {
    const resolved = await resolveRuntime(agentDir);
    const store = new ProfileStore(join(agentDir, "config-profiles"), resolved.kind);
    await store.initialize();
    return { ok: true, service: { resolved, store } };
  } catch (error) {
    return { ok: false, message: preparationFailure(error) };
  }
}

function adaptLiveRuntime(
  pi: PublicExtensionApi,
  context: PublicCommandContext,
): LiveRuntime<RuntimeModel> {
  const registry = context.modelRegistry;
  return {
    resolveModel: (provider, modelId) => registry.find(provider, modelId),
    getApiKey: async (model) => {
      if (registry.getApiKey !== undefined) return registry.getApiKey(model);
      if (registry.getApiKeyAndHeaders !== undefined) {
        const auth = await registry.getApiKeyAndHeaders(model);
        if (!auth.ok) return undefined;
        return auth.apiKey ?? "authenticated-without-api-key";
      }
      if (registry.getApiKeyForProvider !== undefined) {
        return registry.getApiKeyForProvider(model.provider);
      }
      return undefined;
    },
    getCurrentModel: () => context.model,
    getThinkingLevel: () => pi.getThinkingLevel(),
    setModel: (model) => {
      const current = context.model;
      if (current?.provider === model.provider && current.id === model.id) {
        return Promise.resolve(true);
      }
      return pi.setModel(model);
    },
    setThinkingLevel: (level) => {
      if (!thinkingLevels.has(level)) {
        throw new Error("Unsupported thinking level.");
      }
      if (pi.getThinkingLevel() === level) return;
      pi.setThinkingLevel(level);
    },
  };
}

function adaptCommandContext(
  context: PublicCommandContext,
  command: ModelConfigCommand,
): ModelConfigCommandContext {
  const currentModel = context.model;
  return {
    ui: adaptUi(context),
    output: (message) => {
      const visibleMessage =
        command.kind === "status" && message.startsWith("Runtime:")
          ? `${message} ${restartGuidance}`
          : message;
      context.ui.notify(visibleMessage, "info");
    },
    ...(currentModel === undefined
      ? {}
      : {
          model: { provider: currentModel.provider, id: currentModel.id },
          liveModel: {
            provider: currentModel.provider,
            modelId: currentModel.id,
          },
        }),
  };
}

function adaptUi(context: PublicCommandContext): CommandUi {
  return {
    hasUi: context.hasUI,
    select: async (title, options) =>
      context.ui.select(
        title,
        options.map((option) =>
          typeof option === "string" ? option : option.label,
        ),
      ),
    confirm: (title, message) => context.ui.confirm(title, message),
    editor: (title, prefill) => context.ui.editor(title, prefill),
    notify: (message, type) => context.ui.notify(message, type),
  };
}

function buildCompletions(
  prefix: string,
  profileNames: readonly string[],
): Array<{ value: string; label: string }> | null {
  const space = prefix.indexOf(" ");
  if (space < 0) {
    const values = [...rootCompletions, ...profileNames].filter((value) =>
      value.startsWith(prefix),
    );
    return values.length === 0
      ? null
      : values.map((value) => ({ value, label: value }));
  }

  const command = prefix.slice(0, space);
  const namePrefix = prefix.slice(space + 1);
  if (!profileCommands.has(command) || namePrefix.includes(" ")) return null;
  const names = profileNames.filter((name) => name.startsWith(namePrefix));
  return names.length === 0
    ? null
    : names.map((name) => ({ value: `${command} ${name}`, label: name }));
}

function preparationFailure(error: unknown): string {
  if (error instanceof Error) {
    if (error.message.startsWith("No supported configuration")) {
      return "No supported configuration found in the active agent directory.";
    }
    if (error.message.startsWith("Ambiguous runtime configuration")) {
      return "Ambiguous runtime configuration in the active agent directory.";
    }
  }
  return "Model-config initialization failed.";
}
