import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PI_ADAPTER, createSnapshot } from "../src/adapters.js";
import {
  ModelConfigService,
  parseModelConfigArgs,
  type CommandUi,
  type ModelConfigCommandContext,
} from "../src/command-service.js";
import { ProfileStore } from "../src/profile-store.js";
import type { ResolvedRuntime } from "../src/runtime-resolver.js";
import type {
  ApplyResult,
  ConfigSnapshot,
  LiveTarget,
  StoredProfile,
} from "../src/types.js";

const SECRET_SENTINEL = "SECRET_SENTINEL_command_output_must_never_include_config";
const fixedTime = new Date("2026-07-10T16:00:00.000Z");

interface ApplySource {
  profileName?: string;
  recoveryId?: string;
}

interface ApplyCall {
  readonly candidate: ConfigSnapshot;
  readonly source: ApplySource;
}

class RecordingTransaction {
  readonly calls: ApplyCall[] = [];
  applyFailure: Error | undefined;

  constructor(private readonly activePath: string) {}

  async apply(candidate: ConfigSnapshot, source: ApplySource): Promise<ApplyResult> {
    this.calls.push({ candidate, source });
    const failure = this.applyFailure;
    if (failure !== undefined) throw failure;
    const liveTarget = candidate.liveTarget;
    if (liveTarget === undefined) throw new Error("test snapshot must include a live target");

    return {
      runtime: candidate.runtime,
      activePath: this.activePath,
      liveTarget,
      recoveryId: "retained-recovery-id",
      appliedSha256: candidate.sha256,
      restartRequired: true,
    };
  }
}

class ScriptedUi implements CommandUi {
  hasUi = true;
  selected: string | undefined;
  confirmed = true;
  editedText: string | undefined;
  selectFailure: Error | undefined;
  editorFailure: Error | undefined;
  readonly selections: Array<{
    title: string;
    options: Array<string | { label: string; description?: string }>;
  }> = [];
  readonly confirmations: Array<{ title: string; message: string }> = [];
  readonly editors: Array<{ title: string; prefill: string }> = [];
  readonly notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];

  async select(
    title: string,
    options: Array<string | { label: string; description?: string }>,
  ): Promise<string | undefined> {
    this.selections.push({ title, options });
    const failure = this.selectFailure;
    if (failure !== undefined) throw failure;
    return this.selected;
  }

  async confirm(title: string, message: string): Promise<boolean> {
    this.confirmations.push({ title, message });
    return this.confirmed;
  }

  async editor(title: string, prefill: string): Promise<string | undefined> {
    this.editors.push({ title, prefill });
    const failure = this.editorFailure;
    if (failure !== undefined) throw failure;
    return this.editedText;
  }

  notify(message: string, type?: "info" | "warning" | "error"): void {
    this.notifications.push({ message, type });
  }
}
class FaultInjectableProfileStore extends ProfileStore {
  readFailure: Error | undefined;

  override async read(name: string): Promise<StoredProfile> {
    const failure = this.readFailure;
    if (failure !== undefined) throw failure;
    return super.read(name);
  }
}


interface Fixture {
  readonly activePath: string;
  readonly activeText: string;
  readonly resolved: ResolvedRuntime;
  readonly service: ModelConfigService;
  readonly store: FaultInjectableProfileStore;
  readonly transaction: RecordingTransaction;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function configText(modelId: string, label: string): string {
  return [
    "{",
    '  "defaultProvider": "anthropic",',
    `  "defaultModel": "${modelId}",`,
    '  "defaultThinkingLevel": "high",',
    `  "label": "${label}",`,
    `  "credential": "${SECRET_SENTINEL}"`,
    "}",
    "",
  ].join("\n");
}

async function temporaryFixture(t: test.TestContext): Promise<Fixture> {
  const workspace = await mkdtemp(join(tmpdir(), "pi-config-profiles-command-"));
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  const activePath = join(workspace, "settings.json");
  const activeText = configText("claude-live", "active");
  await writeFile(activePath, activeText);
  const resolved: ResolvedRuntime = {
    kind: "pi",
    agentDir: workspace,
    configPath: activePath,
    fileName: "settings.json",
    adapter: PI_ADAPTER,
  };
  const store = new FaultInjectableProfileStore(
    join(workspace, "profile-store"),
    "pi",
    () => new Date(fixedTime),
  );
  await store.initialize();
  const transaction = new RecordingTransaction(activePath);
  const service = new ModelConfigService({
    resolved,
    store,
    transaction,
  });

  return { activePath, activeText, resolved, service, store, transaction };
}

function snapshot(resolved: ResolvedRuntime, text: string): ConfigSnapshot {
  return createSnapshot(resolved, text);
}

function executionContext(
  ui: ScriptedUi,
  output: string[],
): ModelConfigCommandContext {
  return {
    ui,
    output: (message: string) => output.push(message),
    model: { provider: "anthropic", id: "runtime-live" },
    liveModel: { provider: "anthropic", modelId: "runtime-live" },
  };
}

function visibleMessages(ui: ScriptedUi, output: readonly string[]): string {
  return [...output, ...ui.notifications.map(({ message }) => message)].join("\n");
}

function assertNoConfigWasExposed(ui: ScriptedUi, output: readonly string[], text: string): void {
  const visible = visibleMessages(ui, output);
  assert.equal(visible.includes(SECRET_SENTINEL), false, "output must never expose a credential");
  assert.equal(visible.includes(text), false, "output must never expose raw configuration text");
}

test("parses the supported /model-config command union and rejects ambiguous input", () => {
  for (const parserCase of [
    { input: "", expected: { kind: "picker" } },
    { input: "   ", expected: { kind: "picker" } },
    { input: "claude", expected: { kind: "apply", name: "claude" } },
    { input: "save claude", expected: { kind: "save", name: "claude" } },
    { input: "update claude", expected: { kind: "update", name: "claude" } },
    { input: "delete claude", expected: { kind: "delete", name: "claude" } },
    { input: "edit", expected: { kind: "edit" } },
    { input: "edit claude", expected: { kind: "edit", name: "claude" } },
    { input: "list", expected: { kind: "list" } },
    { input: "status", expected: { kind: "status" } },
    { input: "help", expected: { kind: "help" } },
    { input: "restore", expected: { kind: "restore" } },
    { input: "restore recovery-123", expected: { kind: "restore", id: "recovery-123" } },
    { input: "path", expected: { kind: "path" } },
    { input: "path claude", expected: { kind: "path", name: "claude" } },
  ]) {
    assert.deepEqual(parseModelConfigArgs(parserCase.input), parserCase.expected, parserCase.input);
  }

  for (const input of [
    "save",
    "update",
    "delete",
    "save claude extra",
    "edit claude extra",
    "restore recovery-123 extra",
    "path claude extra",
    "unknown claude",
    '"claude"',
    "claude profile",
  ]) {
    assert.throws(() => parseModelConfigArgs(input), /usage|unknown|argument|quote/i, input);
  }
});

test("applies a named profile through the transaction and reports only the live subset plus restart guidance", async (t) => {
  const fixture = await temporaryFixture(t);
  const profileText = configText("claude-3", "saved-profile");
  await fixture.store.save("claude", snapshot(fixture.resolved, profileText));
  const ui = new ScriptedUi();
  const output: string[] = [];

  await fixture.service.execute(
    parseModelConfigArgs("claude"),
    executionContext(ui, output),
  );

  assert.deepEqual(fixture.transaction.calls, [
    {
      candidate: snapshot(fixture.resolved, profileText),
      source: { profileName: "claude" },
    },
  ]);
  assert.equal(
    visibleMessages(ui, output),
    'Applied profile "claude". Live model: anthropic/claude-3. Restart Pi/OMP before relying on other changed settings.',
  );
  assertNoConfigWasExposed(ui, output, profileText);
});

test("uses the profile picker selection and leaves state untouched when it is cancelled", async (t) => {
  const fixture = await temporaryFixture(t);
  const claudeText = configText("claude-3", "claude");
  const codexText = configText("codex-5", "codex");
  await fixture.store.save("claude", snapshot(fixture.resolved, claudeText));
  await fixture.store.save("codex", snapshot(fixture.resolved, codexText));

  const cancelledUi = new ScriptedUi();
  cancelledUi.selected = undefined;
  await fixture.service.execute(parseModelConfigArgs(""), executionContext(cancelledUi, []));
  assert.equal(fixture.transaction.calls.length, 0);

  const selectedUi = new ScriptedUi();
  selectedUi.selected = "codex";
  const output: string[] = [];
  await fixture.service.execute(parseModelConfigArgs(""), executionContext(selectedUi, output));

  assert.equal(selectedUi.selections.length, 1, "the no-argument command must offer stored profiles");
  assert.deepEqual(
    fixture.transaction.calls.map(({ source, candidate }) => ({ source, text: candidate.text })),
    [{ source: { profileName: "codex" }, text: codexText }],
  );
  assertNoConfigWasExposed(selectedUi, output, codexText);
});

test("saves only new profiles, updates only existing profiles, and exposes sorted names for cached completions", async (t) => {
  const fixture = await temporaryFixture(t);
  const ui = new ScriptedUi();
  const output: string[] = [];

  await fixture.service.execute(parseModelConfigArgs("save claude"), executionContext(ui, output));
  assert.equal((await fixture.store.read("claude")).text, fixture.activeText);

  await fixture.service.execute(parseModelConfigArgs("save claude"), executionContext(ui, output));
  assert.match(visibleMessages(ui, output), /already exists/i);
  assert.equal((await fixture.store.read("claude")).text, fixture.activeText);

  const updatedText = configText("claude-4", "updated-active");
  await writeFile(fixture.activePath, updatedText);
  await fixture.service.execute(parseModelConfigArgs("update claude"), executionContext(ui, output));
  assert.equal((await fixture.store.read("claude")).text, updatedText);

  await fixture.service.execute(parseModelConfigArgs("update absent"), executionContext(ui, output));
  assert.match(visibleMessages(ui, output), /not found|does not exist/i);
  assert.deepEqual(await fixture.service.listProfileNames(), ["claude"]);
  assertNoConfigWasExposed(ui, output, updatedText);
});

test("edits active configuration transactionally and saved profiles in storage without applying them", async (t) => {
  const fixture = await temporaryFixture(t);
  const savedText = configText("claude-3", "saved-before-edit");
  const savedEdit = configText("claude-4", "saved-after-edit");
  const activeEdit = configText("claude-5", "active-after-edit");
  await fixture.store.save("claude", snapshot(fixture.resolved, savedText));

  const savedUi = new ScriptedUi();
  savedUi.editedText = savedEdit;
  await fixture.service.execute(parseModelConfigArgs("edit claude"), executionContext(savedUi, []));
  assert.equal((await fixture.store.read("claude")).text, savedEdit);
  assert.equal(fixture.transaction.calls.length, 0);

  const activeUi = new ScriptedUi();
  activeUi.editedText = activeEdit;
  await fixture.service.execute(parseModelConfigArgs("edit"), executionContext(activeUi, []));
  assert.deepEqual(
    fixture.transaction.calls.map(({ candidate, source }) => ({ text: candidate.text, source })),
    [{ text: activeEdit, source: {} }],
  );
});

test("rejects cancelled or invalid editor input without persisting or applying it", async (t) => {
  const fixture = await temporaryFixture(t);
  const savedText = configText("claude-3", "saved-before-invalid-edit");
  await fixture.store.save("claude", snapshot(fixture.resolved, savedText));

  const cancelledUi = new ScriptedUi();
  cancelledUi.editedText = undefined;
  await fixture.service.execute(parseModelConfigArgs("edit claude"), executionContext(cancelledUi, []));
  assert.equal((await fixture.store.read("claude")).text, savedText);

  const invalidUi = new ScriptedUi();
  invalidUi.editedText = `{ "defaultModel": "claude-4", "credential": "${SECRET_SENTINEL}", }`;
  const output: string[] = [];
  await fixture.service.execute(parseModelConfigArgs("edit"), executionContext(invalidUi, output));
  assert.equal(fixture.transaction.calls.length, 0);
  assert.match(visibleMessages(invalidUi, output), /invalid|parse|configuration/i);
  assertNoConfigWasExposed(invalidUi, output, invalidUi.editedText);
});

test("confirms deletion and rejects reserved or absent profile names without deleting anything else", async (t) => {
  const fixture = await temporaryFixture(t);
  const claudeText = configText("claude-3", "delete-target");
  await fixture.store.save("claude", snapshot(fixture.resolved, claudeText));

  const cancelUi = new ScriptedUi();
  cancelUi.confirmed = false;
  await fixture.service.execute(parseModelConfigArgs("delete claude"), executionContext(cancelUi, []));
  assert.equal((await fixture.store.read("claude")).text, claudeText);

  const deleteUi = new ScriptedUi();
  await fixture.service.execute(parseModelConfigArgs("delete claude"), executionContext(deleteUi, []));
  await assert.rejects(() => fixture.store.read("claude"), /not found|ENOENT/i);

  const errorUi = new ScriptedUi();
  const output: string[] = [];
  await fixture.service.execute(parseModelConfigArgs("delete save"), executionContext(errorUi, output));
  await fixture.service.execute(parseModelConfigArgs("delete absent"), executionContext(errorUi, output));
  assert.match(visibleMessages(errorUi, output), /reserved/i);
  assert.match(visibleMessages(errorUi, output), /not found|does not exist/i);
  assertNoConfigWasExposed(errorUi, output, fixture.activeText);
});

test("lists, statuses, and resolves paths without printing saved configuration", async (t) => {
  const fixture = await temporaryFixture(t);
  await fixture.store.save("claude", snapshot(fixture.resolved, fixture.activeText));
  const ui = new ScriptedUi();
  const output: string[] = [];

  await fixture.service.execute(parseModelConfigArgs("list"), executionContext(ui, output));
  await fixture.service.execute(parseModelConfigArgs("status"), executionContext(ui, output));
  await fixture.service.execute(parseModelConfigArgs("path claude"), executionContext(ui, output));
  await fixture.service.execute(parseModelConfigArgs("path"), executionContext(ui, output));

  const visible = visibleMessages(ui, output);
  assert.match(visible, /match(?:es|ed).*claude|claude.*match/i);
  assert.match(visible, /anthropic\/runtime-live/);
  assert.match(visible, /anthropic\/claude-live/);
  assert.equal(visible.includes((await fixture.store.read("claude")).path), true);
  assert.equal(visible.includes(fixture.activePath), true);
  assertNoConfigWasExposed(ui, output, fixture.activeText);

  const modifiedText = configText("claude-modified", "modified");
  await writeFile(fixture.activePath, modifiedText);
  const modifiedUi = new ScriptedUi();
  const modifiedOutput: string[] = [];
  await fixture.service.execute(parseModelConfigArgs("status"), executionContext(modifiedUi, modifiedOutput));
  assert.match(visibleMessages(modifiedUi, modifiedOutput), /modified/i);
  assertNoConfigWasExposed(modifiedUi, modifiedOutput, modifiedText);
});

test("lists recoveries through the picker and restores either a selected or direct recovery transactionally", async (t) => {
  const fixture = await temporaryFixture(t);
  const recoveryText = configText("claude-recovery", "recovery");
  const recovery = await fixture.store.writeRecovery(snapshot(fixture.resolved, recoveryText));

  const pickerUi = new ScriptedUi();
  pickerUi.selected = recovery.id;
  await fixture.service.execute(parseModelConfigArgs("restore"), executionContext(pickerUi, []));
  assert.equal(pickerUi.selections.length, 1, "restore without an id must list recoveries");
  assert.equal(
    pickerUi.selections[0]?.options.some((option) =>
      (typeof option === "string" ? option : option.label).includes(recovery.id),
    ),
    true,
    "the recovery picker must expose the available recovery id",
  );
  assert.deepEqual(fixture.transaction.calls[0]?.source, { recoveryId: recovery.id });
  assert.equal(fixture.transaction.calls[0]?.candidate.text, recoveryText);

  await fixture.service.execute(
    parseModelConfigArgs(`restore ${recovery.id}`),
    executionContext(new ScriptedUi(), []),
  );
  assert.deepEqual(fixture.transaction.calls[1]?.source, { recoveryId: recovery.id });
  assert.equal(fixture.transaction.calls[1]?.candidate.text, recoveryText);
});

test("keeps direct operations usable without UI and returns actionable guidance for UI-required flows", async (t) => {
  const fixture = await temporaryFixture(t);
  const profileText = configText("claude-3", "headless-profile");
  const recovery = await fixture.store.writeRecovery(snapshot(fixture.resolved, profileText));
  await fixture.store.save("claude", snapshot(fixture.resolved, profileText));

  const headlessUi = new ScriptedUi();
  headlessUi.hasUi = false;
  const output: string[] = [];
  const context = executionContext(headlessUi, output);

  await fixture.service.execute(parseModelConfigArgs("claude"), context);
  await fixture.service.execute(parseModelConfigArgs("save current"), context);
  await fixture.service.execute(parseModelConfigArgs("update current"), context);
  await fixture.service.execute(parseModelConfigArgs("list"), context);
  await fixture.service.execute(parseModelConfigArgs("status"), context);
  await fixture.service.execute(parseModelConfigArgs("path claude"), context);
  await fixture.service.execute(parseModelConfigArgs(`restore ${recovery.id}`), context);
  assert.deepEqual(
    fixture.transaction.calls.map(({ source }) => source),
    [{ profileName: "claude" }, { recoveryId: recovery.id }],
  );

  await fixture.service.execute(parseModelConfigArgs(""), context);
  await fixture.service.execute(parseModelConfigArgs("edit"), context);
  await fixture.service.execute(parseModelConfigArgs("delete claude"), context);
  await fixture.service.execute(parseModelConfigArgs("restore"), context);
  const visible = visibleMessages(headlessUi, output);
  assert.match(visible, /interactive|UI|supply/i);
  assert.equal((await fixture.store.read("claude")).text, profileText);
  assertNoConfigWasExposed(headlessUi, output, profileText);
});

test("formats direct transaction results from their declared live target rather than the full configuration", async (t) => {
  const fixture = await temporaryFixture(t);
  const profileText = configText("claude-3", "full-config-with-non-live-settings");
  await fixture.store.save("claude", snapshot(fixture.resolved, profileText));
  const ui = new ScriptedUi();
  const output: string[] = [];

  await fixture.service.execute(parseModelConfigArgs("claude"), executionContext(ui, output));

  const message = visibleMessages(ui, output);
  assert.match(message, /Live model: anthropic\/claude-3/);
  assert.match(message, /Restart Pi\/OMP before relying on other changed settings\./);
  assert.equal(message.includes("full-config-with-non-live-settings"), false);
  assertNoConfigWasExposed(ui, output, profileText);
});

test("redacts hostile dependency failures at store, transaction, editor, and picker boundaries without mutations", async (t) => {
  const dependencyConfig = configText(
    "hostile-dependency-model",
    "hostile dependency raw configuration",
  );
  const rawDependencyFailure = `Hostile dependency failure: ${dependencyConfig}`;
  const failure = new Error(rawDependencyFailure);

  for (const failureCase of [
    {
      name: "store read during direct apply",
      input: "claude",
      boundary: "store",
      expectedOutput: "Unable to apply the selected profile.",
      expectedTransactionCalls: 0,
    },
    {
      name: "transaction apply",
      input: "claude",
      boundary: "transaction",
      expectedOutput: "Unable to apply the selected profile.",
      expectedTransactionCalls: 1,
    },
    {
      name: "editor launch",
      input: "edit claude",
      boundary: "editor",
      expectedOutput: "Unable to edit the configuration.",
      expectedTransactionCalls: 0,
    },
    {
      name: "picker selection",
      input: "",
      boundary: "picker",
      expectedOutput: "Unable to apply the selected profile.",
      expectedTransactionCalls: 0,
    },
  ] as const) {
    await t.test(failureCase.name, async (t) => {
      const fixture = await temporaryFixture(t);
      const savedText = configText("claude-3", "saved-before-hostile-dependency");
      await fixture.store.save("claude", snapshot(fixture.resolved, savedText));
      const ui = new ScriptedUi();
      const output: string[] = [];

      switch (failureCase.boundary) {
        case "store":
          fixture.store.readFailure = failure;
          break;
        case "transaction":
          fixture.transaction.applyFailure = failure;
          break;
        case "editor":
          ui.editorFailure = failure;
          break;
        case "picker":
          ui.selectFailure = failure;
          break;
      }

      await fixture.service.execute(
        parseModelConfigArgs(failureCase.input),
        executionContext(ui, output),
      );

      assert.equal(visibleMessages(ui, output), failureCase.expectedOutput);
      assertNoConfigWasExposed(ui, output, dependencyConfig);
      assert.equal(
        visibleMessages(ui, output).includes(rawDependencyFailure),
        false,
        "output must not expose a raw dependency error",
      );
      assert.equal(await readFile(fixture.activePath, "utf8"), fixture.activeText);
      fixture.store.readFailure = undefined;
      assert.equal((await fixture.store.read("claude")).text, savedText);
      assert.equal(fixture.transaction.calls.length, failureCase.expectedTransactionCalls);
    });
  }
});
