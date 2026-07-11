import { readFile } from "node:fs/promises";

import { createSnapshot } from "./adapters.js";
import { validateProfileName, type ProfileStore } from "./profile-store.js";
import type { ResolvedRuntime } from "./runtime-resolver.js";
import type { ApplyResult, ConfigSnapshot, LiveTarget, StoredProfile } from "./types.js";

export type ModelConfigCommand =
  | { kind: "picker" }
  | { kind: "apply"; name: string }
  | { kind: "save" | "update" | "delete"; name: string }
  | { kind: "edit"; name?: string }
  | { kind: "list" | "status" | "help" }
  | { kind: "restore"; id?: string }
  | { kind: "path"; name?: string };

export interface CommandUi {
  hasUi: boolean;
  select(
    title: string,
    options: Array<string | { label: string; description?: string }>,
  ): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  editor(title: string, prefill: string): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface ModelConfigCommandContext {
  ui: CommandUi;
  output(message: string): void;
  liveModel?: LiveTarget;
  model?: { provider: string; id: string };
}

interface ApplySource {
  profileName?: string;
  recoveryId?: string;
}

interface TransactionEngine {
  apply(candidate: ConfigSnapshot, source: ApplySource): Promise<ApplyResult>;
}

interface ModelConfigServiceDependencies {
  resolved: ResolvedRuntime;
  store: ProfileStore;
  transaction: TransactionEngine;
}

const directCommands = new Set(["save", "update", "delete"]);
const optionalArgumentCommands = new Set(["edit", "restore", "path"]);
const noArgumentCommands = new Set(["list", "status", "help"]);

export function parseModelConfigArgs(input: string): ModelConfigCommand {
  const trimmed = input.trim();
  if (trimmed.length === 0) return { kind: "picker" };
  if (trimmed.includes('"') || trimmed.includes("'")) {
    throw new Error("Quoted profile names are not supported.");
  }

  const parts = trimmed.split(/\s+/u);
  const command = parts[0];
  if (command === undefined) return { kind: "picker" };

  if (directCommands.has(command)) {
    if (parts.length !== 2 || parts[1] === undefined) {
      throw new Error(`Usage: /model-config ${command} <name>`);
    }
    return { kind: command as "save" | "update" | "delete", name: parts[1] };
  }

  if (optionalArgumentCommands.has(command)) {
    if (parts.length > 2) throw new Error(`Too many arguments for ${command}.`);
    const argument = parts[1];
    if (command === "edit") {
      return argument === undefined ? { kind: "edit" } : { kind: "edit", name: argument };
    }
    if (command === "restore") {
      return argument === undefined
        ? { kind: "restore" }
        : { kind: "restore", id: argument };
    }
    return argument === undefined ? { kind: "path" } : { kind: "path", name: argument };
  }

  if (noArgumentCommands.has(command)) {
    if (parts.length !== 1) throw new Error(`Too many arguments for ${command}.`);
    return { kind: command as "list" | "status" | "help" };
  }

  if (parts.length !== 1) throw new Error(`Unknown command or extra argument: ${command}`);
  return { kind: "apply", name: command };
}

export class ModelConfigService {
  constructor(private readonly dependencies: ModelConfigServiceDependencies) {}

  async listProfileNames(): Promise<string[]> {
    return (await this.dependencies.store.list()).map(({ name }) => name);
  }

  async execute(command: ModelConfigCommand, context: ModelConfigCommandContext): Promise<void> {
    try {
      switch (command.kind) {
        case "picker":
          await this.pickAndApply(context);
          return;
        case "apply":
          await this.applyProfile(command.name, context);
          return;
        case "save":
          await this.saveActive(command.name, false, context);
          return;
        case "update":
          await this.saveActive(command.name, true, context);
          return;
        case "edit":
          await this.edit(command.name, context);
          return;
        case "delete":
          await this.remove(command.name, context);
          return;
        case "list":
          await this.list(context);
          return;
        case "status":
          await this.status(context);
          return;
        case "restore":
          await this.restore(command.id, context);
          return;
        case "path":
          await this.path(command.name, context);
          return;
        case "help":
          context.output(
            "Usage: /model-config [profile|save|update|edit|delete|list|status|restore|path|help]",
          );
      }
    } catch {
      context.output(this.failureMessage(command));
    }
  }

  private async pickAndApply(context: ModelConfigCommandContext): Promise<void> {
    if (!this.requireUi(context, "Supply a profile name to apply without an interactive UI.")) return;
    const names = await this.listProfileNames();
    const selected = await context.ui.select("Apply a model configuration profile", names);
    if (selected !== undefined) await this.applyProfile(selected, context);
  }

  private async applyProfile(name: string, context: ModelConfigCommandContext): Promise<void> {
    if (!this.acceptProfileName(name, context)) return;
    const profile = await this.dependencies.store.read(name);
    const result = await this.dependencies.transaction.apply(this.snapshot(profile), {
      profileName: name,
    });
    context.output(this.applyMessage(`Applied profile "${name}".`, result));
  }

  private async saveActive(
    name: string,
    update: boolean,
    context: ModelConfigCommandContext,
  ): Promise<void> {
    if (!this.acceptProfileName(name, context)) return;
    const names = await this.listProfileNames();
    const exists = names.includes(name);
    if (!update && exists) {
      context.output(`Profile "${name}" already exists.`);
      return;
    }
    if (update && !exists) {
      context.output(`Profile "${name}" was not found.`);
      return;
    }

    const candidate = await this.activeSnapshot(context);
    if (update) {
      await this.dependencies.store.update(name, candidate);
      context.output(`Updated profile "${name}".`);
    } else {
      await this.dependencies.store.save(name, candidate);
      context.output(`Saved profile "${name}".`);
    }
  }

  private async edit(
    name: string | undefined,
    context: ModelConfigCommandContext,
  ): Promise<void> {
    if (!this.requireUi(context, "Editing requires an interactive UI.")) return;

    if (name !== undefined) {
      if (!this.acceptProfileName(name, context)) return;
      const profile = await this.dependencies.store.read(name);
      const edited = await context.ui.editor(`Edit profile "${name}"`, profile.text);
      if (edited === undefined) return;
      const candidate = this.editedSnapshot(edited, profile.metadata.capturedLiveTarget, context);
      if (candidate === undefined) return;
      await this.dependencies.store.update(name, candidate);
      context.output(`Updated profile "${name}".`);
      return;
    }

    const activeText = await readFile(this.dependencies.resolved.configPath, "utf8");
    const edited = await context.ui.editor("Edit active model configuration", activeText);
    if (edited === undefined) return;
    const candidate = this.editedSnapshot(edited, this.currentLiveTarget(context), context);
    if (candidate === undefined) return;
    const result = await this.dependencies.transaction.apply(candidate, {});
    context.output(this.applyMessage("Applied edited active configuration.", result));
  }

  private async remove(name: string, context: ModelConfigCommandContext): Promise<void> {
    if (!this.requireUi(context, "Deleting a profile requires an interactive UI.")) return;
    if (!this.acceptProfileName(name, context)) return;
    if (!(await this.listProfileNames()).includes(name)) {
      context.output(`Profile "${name}" was not found.`);
      return;
    }
    const confirmed = await context.ui.confirm(
      "Delete model configuration profile",
      `Delete profile "${name}"?`,
    );
    if (!confirmed) return;
    await this.dependencies.store.remove(name);
    context.output(`Deleted profile "${name}".`);
  }

  private async list(context: ModelConfigCommandContext): Promise<void> {
    const names = await this.listProfileNames();
    context.output(names.length === 0 ? "No saved profiles." : `Saved profiles: ${names.join(", ")}`);
  }

  private async status(context: ModelConfigCommandContext): Promise<void> {
    const candidate = await this.activeSnapshot(context);
    const matchedProfile = await this.dependencies.store.matchActiveHash(candidate.sha256);
    const liveTarget = this.currentLiveTarget(context);
    const match =
      matchedProfile === undefined
        ? "Active configuration is modified or does not match a saved profile."
        : `Active configuration matches profile "${matchedProfile}".`;
    context.output(
      [
        `Runtime: ${this.dependencies.resolved.kind}.`,
        `Active path: ${this.dependencies.resolved.configPath}.`,
        match,
        `Live model: ${this.formatTarget(liveTarget)}.`,
        `On-disk default: ${this.formatTarget(candidate.liveTarget)}.`,
      ].join(" "),
    );
  }

  private async restore(
    id: string | undefined,
    context: ModelConfigCommandContext,
  ): Promise<void> {
    let selectedId = id;
    if (selectedId === undefined) {
      if (!this.requireUi(context, "Supply a recovery id to restore without an interactive UI.")) {
        return;
      }
      const recoveries = await this.dependencies.store.listRecovery();
      selectedId = await context.ui.select(
        "Restore a model configuration recovery",
        recoveries.map(({ id: recoveryId }) => recoveryId),
      );
      if (selectedId === undefined) return;
    }

    const recovery = await this.dependencies.store.readRecovery(selectedId);
    const result = await this.dependencies.transaction.apply(this.snapshot(recovery), {
      recoveryId: selectedId,
    });
    context.output(this.applyMessage(`Restored recovery "${selectedId}".`, result));
  }

  private async path(name: string | undefined, context: ModelConfigCommandContext): Promise<void> {
    if (name === undefined) {
      context.output(`Active configuration path: ${this.dependencies.resolved.configPath}`);
      return;
    }
    if (!this.acceptProfileName(name, context)) return;
    const profile = await this.dependencies.store.read(name);
    context.output(`Profile "${name}" path: ${profile.path}`);
  }

  private async activeSnapshot(context: ModelConfigCommandContext): Promise<ConfigSnapshot> {
    const text = await readFile(this.dependencies.resolved.configPath, "utf8");
    return createSnapshot(this.dependencies.resolved, text, this.currentLiveTarget(context));
  }

  private snapshot(profile: StoredProfile): ConfigSnapshot {
    return createSnapshot(
      this.dependencies.resolved,
      profile.text,
      profile.metadata.capturedLiveTarget,
    );
  }

  private editedSnapshot(
    text: string,
    captured: LiveTarget | undefined,
    context: ModelConfigCommandContext,
  ): ConfigSnapshot | undefined {
    try {
      return createSnapshot(this.dependencies.resolved, text, captured);
    } catch {
      context.output("Edited configuration is invalid and was not changed.");
      return undefined;
    }
  }

  private currentLiveTarget(context: ModelConfigCommandContext): LiveTarget | undefined {
    if (context.liveModel !== undefined) return context.liveModel;
    if (context.model !== undefined) {
      return { provider: context.model.provider, modelId: context.model.id };
    }
    return undefined;
  }

  private applyMessage(prefix: string, result: ApplyResult): string {
    return `${prefix} Live model: ${this.formatTarget(result.liveTarget)}. Restart Pi/OMP before relying on other changed settings.`;
  }

  private formatTarget(target: LiveTarget | undefined): string {
    return target === undefined ? "unavailable" : `${target.provider}/${target.modelId}`;
  }

  private acceptProfileName(name: string, context: ModelConfigCommandContext): boolean {
    try {
      validateProfileName(name);
      return true;
    } catch {
      context.output(`Profile name "${name}" is invalid or reserved.`);
      return false;
    }
  }

  private requireUi(context: ModelConfigCommandContext, message: string): boolean {
    if (context.ui.hasUi) return true;
    context.output(message);
    return false;
  }

  private failureMessage(command: ModelConfigCommand): string {
    switch (command.kind) {
      case "picker":
      case "apply":
        return "Unable to apply the selected profile.";
      case "save":
        return "Unable to save the profile.";
      case "update":
        return "Unable to update the profile.";
      case "edit":
        return "Unable to edit the configuration.";
      case "delete":
        return "Unable to delete the profile.";
      case "list":
        return "Unable to list profiles.";
      case "status":
        return "Unable to read model configuration status.";
      case "restore":
        return "Unable to restore the recovery.";
      case "path":
        return "Unable to resolve the requested path.";
      case "help":
        return "Unable to show model configuration help.";
    }
  }
}
