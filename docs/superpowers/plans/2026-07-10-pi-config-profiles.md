# Pi Config Profiles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish `pi-config-profiles@0.1.0`, a Pi and OMP extension that saves, edits, applies, and recovers private full user-config snapshots through `/model-config`.

**Architecture:** A public extension command calls a shared service built from three boundaries: runtime-specific config adapters, a private profile store with same-directory atomic writes, and a transaction coordinator that rolls disk and live model state back together. The package changes the current model and thinking level immediately, writes the complete selected config to disk, and reports that other settings require a process restart.

**Tech Stack:** TypeScript ESM, Node.js built-ins, Pi public extension API, OMP's Pi compatibility layer, `yaml@2.9.0`, Node test runner through `tsx@4.23.0`, TypeScript 7, npm, GitHub Actions.

## Global Constraints

- Package name `pi-config-profiles`; initial version `0.1.0`; MIT license.
- Support Pi `settings.json` and OMP `config.yml` or `config.yaml` in the user agent directory returned by `getAgentDir()`.
- Import runtime APIs from `@earendil-works/pi-coding-agent`; declare the peer range as `"*"`.
- Declare both `pi.extensions` and `omp.extensions` as `./extensions/index.ts`.
- Pin every direct dependency and dev dependency to an exact version; add no lifecycle scripts.
- Store profiles only under `<agent-dir>/config-profiles`; never commit or package them.
- Preserve config text exactly after validation; never log or echo complete config lines.
- Use `0700` directories and `0600` files where POSIX permissions apply.
- Validate and authenticate the target model before the first mutation.
- Write a recovery snapshot before active replacement; use a temporary file in the active file's directory and atomic rename.
- Roll disk bytes, file mode, live model, and thinking level back after any post-replacement failure.
- Do not call `ctx.reload()` after applying a profile. Report that non-model settings require a Pi/OMP restart.
- Manage user config only; do not mutate project-local settings or credential stores.
- Author commits with the user's configured Git identity. Add no AI attribution or co-author trailers.
- Use TDD for every production behavior: observe the focused test fail for the intended reason, implement the minimum code, rerun focused and affected tests, then commit green.

## Planned File Map

```text
.
├── .github/workflows/ci.yml          # Cross-platform type-check/test/package gate
├── .gitignore                        # Dependencies, test output, tarballs, private runtime state
├── CHANGELOG.md                      # 0.1.0 release notes, written after behavior works
├── LICENSE                           # MIT license
├── README.md                         # Installation, command reference, restart/security/recovery docs
├── extensions/index.ts               # Pi/OMP entrypoint and public command registration
├── package.json                      # npm identity, exact dependencies, Pi/OMP manifests, scripts
├── tsconfig.json                     # Strict ESM type-check configuration
├── src/adapters.ts                   # Pi JSON and OMP YAML parsing and live-target derivation
├── src/atomic-write.ts               # Same-directory durable temporary write and atomic rename
├── src/command-service.ts            # Command parser, UI/no-UI behavior, picker/editor flows
├── src/profile-store.ts              # Private profiles, metadata, state, recovery, permissions
├── src/runtime-resolver.ts            # getAgentDir-based Pi/OMP active config discovery
├── src/transaction.ts                # Preflight, recovery, replacement, live switch, rollback
├── src/types.ts                      # Shared discriminated unions and dependency contracts
├── test/adapters.test.ts             # Format validation and target extraction
├── test/atomic-write.test.ts          # Atomic replacement and cleanup behavior
├── test/command-service.test.ts       # Command forms, UI behavior, output redaction
├── test/package-contract.test.mjs     # npm manifest and publish surface contract
├── test/profile-store.test.ts         # Private persistence and hash state
├── test/runtime-resolver.test.ts      # Runtime detection and ambiguity behavior
├── test/transaction.test.ts           # Failure-injection transaction invariants
└── test/smoke/                        # Isolated Pi/OMP package loading and command discovery
```

---

### Task 1: Initialize the publishable package and test harness

**Files:**
- Create: `test/package-contract.test.mjs`
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.gitignore`
- Create: `LICENSE`

**Interfaces:**
- Consumes: approved design at `docs/superpowers/specs/2026-07-10-pi-config-profiles-design.md`.
- Produces: npm scripts `test`, `typecheck`, `check`, and `pack:check`; both extension manifests pointing at `extensions/index.ts`; exact toolchain dependencies available to every later task.

- [ ] **Step 1: Write the failing package-contract test**

Create `test/package-contract.test.mjs` with assertions that load `package.json` and require the release identity before the manifest exists:

```js
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

test("publishes one Pi and OMP extension without lifecycle scripts", () => {
  assert.equal(pkg.name, "pi-config-profiles");
  assert.equal(pkg.version, "0.1.0");
  assert.deepEqual(pkg.pi.extensions, ["./extensions/index.ts"]);
  assert.deepEqual(pkg.omp.extensions, ["./extensions/index.ts"]);
  assert.ok(pkg.keywords.includes("pi-package"));
  for (const name of ["preinstall", "install", "postinstall", "prepare"]) {
    assert.equal(pkg.scripts?.[name], undefined);
  }
});

test("pins direct dependencies and publishes through an allowlist", () => {
  for (const version of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.match(version, /^\d+\.\d+\.\d+$/);
  }
  assert.equal(pkg.peerDependencies["@earendil-works/pi-coding-agent"], "*");
  assert.deepEqual(pkg.files, ["extensions", "src", "README.md", "CHANGELOG.md", "LICENSE"]);
  assert.equal(pkg.publishConfig.access, "public");
});
```

- [ ] **Step 2: Run the test and observe the intended failure**

Run:

```bash
node --test test/package-contract.test.mjs
```

Expected: FAIL with `ENOENT` for `package.json`.

- [ ] **Step 3: Create the package manifest and strict TypeScript config**

Create `package.json` with this release contract; confirm exact dev versions against npm before installation and update this plan record only if a listed version has disappeared:

```json
{
  "name": "pi-config-profiles",
  "version": "0.1.0",
  "description": "Save and switch private full-config profiles in Pi and OMP.",
  "type": "module",
  "license": "MIT",
  "author": "Josh Whiteley",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/joshwhiteley/pi-config-profiles.git"
  },
  "homepage": "https://github.com/joshwhiteley/pi-config-profiles#readme",
  "bugs": {
    "url": "https://github.com/joshwhiteley/pi-config-profiles/issues"
  },
  "keywords": [
    "pi-package",
    "pi",
    "omp",
    "pi-extension",
    "config-profiles",
    "model-config"
  ],
  "files": ["extensions", "src", "README.md", "CHANGELOG.md", "LICENSE"],
  "exports": {
    ".": "./extensions/index.ts"
  },
  "pi": {
    "extensions": ["./extensions/index.ts"]
  },
  "omp": {
    "extensions": ["./extensions/index.ts"]
  },
  "scripts": {
    "test": "tsx --test",
    "typecheck": "tsc --noEmit",
    "check": "npm run typecheck && npm test",
    "pack:check": "npm pack --dry-run"
  },
  "engines": {
    "node": ">=20"
  },
  "dependencies": {
    "yaml": "2.9.0"
  },
  "peerDependencies": {
    "@earendil-works/pi-coding-agent": "*"
  },
  "devDependencies": {
    "@earendil-works/pi-coding-agent": "0.80.6",
    "@types/node": "26.1.1",
    "tsx": "4.23.0",
    "typescript": "7.0.2"
  },
  "publishConfig": {
    "access": "public"
  }
}
```

Create `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noEmit": true,
    "types": ["node"]
  },
  "include": ["extensions/**/*.ts", "src/**/*.ts", "test/**/*.ts"]
}
```

Create `.gitignore`:

```gitignore
node_modules/
coverage/
*.tgz
.DS_Store
config-profiles/
```

Create the standard MIT `LICENSE` with copyright year 2026 and Josh Whiteley.

- [ ] **Step 4: Install exact dependencies and verify the scaffold**

Run:

```bash
npm install --ignore-scripts
node --test test/package-contract.test.mjs
npm run typecheck
```

Expected: package-contract tests PASS; type-check exits 0 with no source files beyond tests. Inspect `package-lock.json`; commit it because it is the package dependency ground truth.

- [ ] **Step 5: Commit the green scaffold**

```bash
git add package.json package-lock.json tsconfig.json .gitignore LICENSE test/package-contract.test.mjs
git commit -m "Initialize Pi config profiles package"
```

---

### Task 2: Add private profile storage and atomic file primitives

**Files:**
- Create: `src/types.ts`
- Create: `src/atomic-write.ts`
- Create: `src/profile-store.ts`
- Create: `test/atomic-write.test.ts`
- Create: `test/profile-store.test.ts`

**Interfaces:**
- Consumes: Node filesystem APIs and `yaml` only through later adapters.
- Produces:
  - `RuntimeKind = "pi" | "omp"`
  - `LiveTarget`, `ProfileMetadata`, `StoredProfile`, `RecoveryEntry`, `AppliedState`
  - `atomicWriteFile(path, bytes, options): Promise<void>`
  - `validateProfileName(name): string`
  - `ProfileStore` methods `initialize`, `save`, `update`, `read`, `list`, `remove`, `writeRecovery`, `listRecovery`, `readRecovery`, `readState`, `writeState`, and `matchActiveHash`.

- [ ] **Step 1: Have the Tester agent write failing atomic-write and store tests**

The tests must use real temporary directories and seeded secret text. Required assertions:

```ts
await assert.rejects(() => store.save("../escape", snapshot), /invalid profile name/i);
await store.save("codex", snapshot);
await assert.rejects(() => store.save("codex", snapshot), /already exists/i);
assert.equal((await store.read("codex")).text, snapshot.text);
assert.equal(JSON.stringify((await store.read("codex")).metadata).includes("SECRET_SENTINEL"), false);
assert.equal(await store.matchActiveHash(snapshot.sha256), "codex");
```

Atomic-write tests must inject a rename failure, verify the original target bytes remain unchanged, and verify the temporary file is removed. POSIX-only assertions check `0o700` directories and `0o600` files.

- [ ] **Step 2: Run focused tests and observe missing-module failures**

```bash
npx tsx --test test/atomic-write.test.ts test/profile-store.test.ts
```

Expected: FAIL because `src/atomic-write.ts` and `src/profile-store.ts` do not exist.

- [ ] **Step 3: Define shared storage types**

Create `src/types.ts` with these stable shapes:

```ts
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
```

Use `exactOptionalPropertyTypes`: omit absent properties instead of assigning `undefined`.

- [ ] **Step 4: Implement same-directory atomic writes**

Create `src/atomic-write.ts`. The implementation must:

```ts
export interface AtomicWriteOptions {
  mode?: number;
  fsync?: boolean;
  rename?: (from: string, to: string) => Promise<void>;
}

export async function atomicWriteFile(
  targetPath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void>;
```

Implementation sequence: `mkdir(dirname, { recursive: true })`; create a collision-resistant hidden temp with `open(..., "wx", mode)`; write; `sync()` when enabled; close; `chmod`; injected/default rename; remove the temp in `finally` when rename did not consume it. Do not catch and suppress the primary error.

- [ ] **Step 5: Implement the private profile store**

Create `src/profile-store.ts` with constructor injection for clock and atomic writer:

```ts
export class ProfileStore {
  constructor(
    readonly root: string,
    private readonly runtime: RuntimeKind,
    private readonly now: () => Date = () => new Date(),
    private readonly writeAtomic = atomicWriteFile,
  ) {}
  // methods named in Interfaces
}
```

Use SHA-256 from `node:crypto`, validate every resolved path remains under `root`, create recovery IDs from an ISO timestamp plus random suffix, and write JSON metadata with a final newline. Preserve snapshot text without serialization. `remove` deletes one validated profile directory and never touches `recovery`.

- [ ] **Step 6: Run focused and affected tests**

```bash
npx tsx --test test/atomic-write.test.ts test/profile-store.test.ts
npm run typecheck
```

Expected: PASS with no warnings or leaked sentinel content.

- [ ] **Step 7: Commit private storage**

```bash
git add src/types.ts src/atomic-write.ts src/profile-store.ts test/atomic-write.test.ts test/profile-store.test.ts
git commit -m "Add private profile storage"
```

---

### Task 3: Add Pi and OMP runtime resolution and config adapters

**Files:**
- Create: `src/runtime-resolver.ts`
- Create: `src/adapters.ts`
- Create: `test/runtime-resolver.test.ts`
- Create: `test/adapters.test.ts`

**Interfaces:**
- Consumes: `RuntimeKind`, `LiveTarget`, and `ConfigSnapshot` from `src/types.ts`.
- Produces:
  - `ResolvedRuntime { kind, agentDir, configPath, fileName, adapter }`
  - `resolveRuntime(agentDir): Promise<ResolvedRuntime>`
  - `ConfigAdapter.parse(text): ParsedConfig`
  - `ConfigAdapter.deriveLiveTarget(parsed, captured?): LiveTarget`
  - `createSnapshot(resolved, text, captured?): ConfigSnapshot`.

- [ ] **Step 1: Have the Tester agent write failing resolver and adapter tests**

Cover one file per runtime, both YAML spellings, no file, both YAML spellings, Pi+OMP coexistence, invalid syntax, arrays/scalars at root, thinking-suffix extraction, Pi defaults, OMP defaults, and metadata fallback. Include a model ID containing punctuation so suffix parsing only removes a recognized final thinking token.

Representative assertions:

```ts
assert.equal((await resolveRuntime(piDir)).kind, "pi");
await assert.rejects(() => resolveRuntime(ambiguousDir), /ambiguous/i);
assert.deepEqual(
  OMP_ADAPTER.deriveLiveTarget(OMP_ADAPTER.parse("modelRoles:\n  default: anthropic/claude-sonnet-4:high\n")),
  { provider: "anthropic", modelId: "claude-sonnet-4", thinkingLevel: "high" },
);
assert.deepEqual(
  PI_ADAPTER.deriveLiveTarget(PI_ADAPTER.parse('{"defaultProvider":"anthropic","defaultModel":"claude-sonnet-4"}')),
  { provider: "anthropic", modelId: "claude-sonnet-4" },
);
```

- [ ] **Step 2: Run focused tests and observe missing-module failures**

```bash
npx tsx --test test/runtime-resolver.test.ts test/adapters.test.ts
```

Expected: FAIL because resolver and adapters are missing.

- [ ] **Step 3: Implement runtime resolution**

Create `src/runtime-resolver.ts`:

```ts
export interface ResolvedRuntime {
  kind: RuntimeKind;
  agentDir: string;
  configPath: string;
  fileName: ConfigSnapshot["fileName"];
  adapter: ConfigAdapter;
}

export async function resolveRuntime(agentDir: string): Promise<ResolvedRuntime>;
```

Check exactly `settings.json`, `config.yml`, and `config.yaml` with `stat`. Return only when one supported file exists. Error messages list inspected paths, not contents.

- [ ] **Step 4: Implement strict adapters**

Create `src/adapters.ts`. Use `YAML.parseDocument(text, { prettyErrors: false })`, reject document errors with line/column only, convert to JS, and require a plain object. JSON errors must be reduced to location/message without echoing input.

Define recognized thinking values in one set. Validate provider/model strings are non-empty. For OMP, split only a recognized suffix after the last colon. For Pi, use separate provider and model fields. Both adapters accept captured metadata only when config fields cannot produce a complete target.

`createSnapshot` hashes the exact source text and retains its exact filename.

- [ ] **Step 5: Run focused and affected tests**

```bash
npx tsx --test test/runtime-resolver.test.ts test/adapters.test.ts test/profile-store.test.ts
npm run typecheck
```

Expected: PASS.

- [ ] **Step 6: Commit runtime adapters**

```bash
git add src/runtime-resolver.ts src/adapters.ts test/runtime-resolver.test.ts test/adapters.test.ts
git commit -m "Add Pi and OMP config adapters"
```

---

### Task 4: Add transactional profile switching and rollback

**Files:**
- Create: `src/transaction.ts`
- Create: `test/transaction.test.ts`
- Modify: `src/types.ts`
- Modify: `src/profile-store.ts` only if the transaction test identifies a missing recovery primitive.

**Interfaces:**
- Consumes: `ResolvedRuntime`, `ConfigAdapter`, `ProfileStore`, `atomicWriteFile`.
- Produces:
  - `LiveRuntime<ModelT>` dependency boundary.
  - `ProfileTransaction<ModelT>.apply(candidate, source): Promise<ApplyResult>`.
  - `ApplyResult` with runtime, active path, live target, recovery ID, applied hash, and `restartRequired: true`.

- [ ] **Step 1: Have the Tester agent write the transaction failure matrix first**

Use a fake live runtime plus real temporary files. Expose injected failure points for recovery write, active rename, set model, set thinking, and state write. Each test records operation order.

Required dependency contract:

```ts
export interface LiveRuntime<ModelT> {
  resolveModel(provider: string, modelId: string): ModelT | undefined;
  getApiKey(model: ModelT): Promise<string | undefined>;
  getCurrentModel(): ModelT | undefined;
  getThinkingLevel(): string | undefined;
  setModel(model: ModelT): Promise<boolean>;
  setThinkingLevel(level: string): void;
}
```

Required invariants:

```ts
assert.deepEqual(events.slice(0, 3), ["preflight-auth", "recovery-write", "active-replace"]);
assert.equal(await readFile(activePath, "utf8"), originalText);
assert.equal(fakeLive.currentModel, originalModel);
assert.equal(fakeLive.thinkingLevel, originalThinking);
assert.ok((await store.listRecovery()).length >= 1);
```

Seed every candidate with `SECRET_SENTINEL` and assert thrown messages exclude it.

- [ ] **Step 2: Run the transaction tests and observe the missing-module failure**

```bash
npx tsx --test test/transaction.test.ts
```

Expected: FAIL because `src/transaction.ts` does not exist.

- [ ] **Step 3: Implement preflight and apply result types**

Add to `src/types.ts`:

```ts
export interface ApplyResult {
  runtime: RuntimeKind;
  activePath: string;
  liveTarget: LiveTarget;
  recoveryId: string;
  appliedSha256: string;
  restartRequired: true;
}
```

Create `ProfileTransaction` with injected `ProfileStore`, live runtime, adapter, active path, file mode reader, and atomic writer. Preflight must finish parsing, target resolution, and API-key lookup before calling the store or writer.

- [ ] **Step 4: Implement commit and rollback**

Implement the ordered sequence from the spec. Capture prior bytes/mode/model/thinking. After replacement, any failure triggers disk restoration first and live restoration second. Collect rollback errors and throw a redacted `ProfileApplyError` containing the recovery path and separate primary/rollback messages.

Do not call `ctx.reload()`. Do not delete the recovery entry after success or failure.

- [ ] **Step 5: Run the failure matrix and all core tests**

```bash
npx tsx --test test/transaction.test.ts test/atomic-write.test.ts test/profile-store.test.ts test/adapters.test.ts
npm run typecheck
```

Expected: PASS; operation-order assertions prove preflight and recovery ordering.

- [ ] **Step 6: Commit transaction behavior**

```bash
git add src/types.ts src/profile-store.ts src/transaction.ts test/transaction.test.ts
git commit -m "Add transactional profile switching"
```

---

### Task 5: Add the `/model-config` command interface

**Files:**
- Create: `src/command-service.ts`
- Create: `extensions/index.ts`
- Create: `test/command-service.test.ts`

**Interfaces:**
- Consumes: runtime resolver, adapters, profile store, transaction engine, Pi public `ExtensionAPI` and `ExtensionCommandContext`.
- Produces:
  - `parseModelConfigArgs(input): ModelConfigCommand`
  - `ModelConfigService.execute(command, context): Promise<void>`
  - extension default factory registering `model-config` and synchronous cached completions.

- [ ] **Step 1: Have the Tester agent write parser, UI, and redaction tests**

Define this command union in the test contract:

```ts
type ModelConfigCommand =
  | { kind: "picker" }
  | { kind: "apply"; name: string }
  | { kind: "save" | "update" | "delete"; name: string }
  | { kind: "edit"; name?: string }
  | { kind: "list" | "status" | "help" }
  | { kind: "restore"; id?: string }
  | { kind: "path"; name?: string };
```

Tests cover direct profile names, quoted/whitespace rejection if unsupported, reserved names, picker cancellation, delete confirmation, editor cancellation, invalid editor text, no-UI rejection, named no-UI operations, completions, status exact/modified state, and restart copy.

The success message must include:

```text
Applied profile "claude". Live model: anthropic/claude-…. Restart Pi/OMP before relying on other changed settings.
```

It must not include `SECRET_SENTINEL`.

- [ ] **Step 2: Run focused tests and observe the missing-module failure**

```bash
npx tsx --test test/command-service.test.ts
```

Expected: FAIL because the command service and extension are missing.

- [ ] **Step 3: Implement the command parser and service**

Create `src/command-service.ts` with exact subcommands from the spec. Keep parsing independent from UI. `save` refuses existing profiles; `update` requires one; `delete` confirms in UI; active `edit` runs through the transaction; profile `edit` validates and updates only the snapshot; `restore` reads recovery and calls the transaction.

Use injected output and UI interfaces in tests:

```ts
export interface CommandUi {
  hasUi: boolean;
  select(title: string, options: Array<string | { label: string; description?: string }>): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  editor(title: string, prefill: string): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}
```

`status` reports runtime, exact active path, profile match or modified state, live model, and on-disk default. It prints no file content.

- [ ] **Step 4: Register the extension using public APIs**

Create `extensions/index.ts` as an async factory. Call `getAgentDir()`, resolve the runtime, initialize the store, cache names, and register:

```ts
pi.registerCommand("model-config", {
  description: "Save, edit, apply, and recover Pi/OMP config profiles",
  getArgumentCompletions(prefix) {
    return buildCompletions(prefix, cachedProfileNames);
  },
  handler: async (args, ctx) => {
    await service.execute(parseModelConfigArgs(args), adaptContext(pi, ctx));
    cachedProfileNames = await service.listProfileNames();
  },
});
```

The live adapter uses `ctx.modelRegistry.find(provider, modelId)`, `ctx.modelRegistry.getApiKey(model)`, `ctx.model`, `pi.getThinkingLevel()`, `pi.setModel(model)`, and `pi.setThinkingLevel(level)`. Keep the cast from string to the SDK thinking-level type in this one boundary and validate the string first.

If runtime resolution fails at extension load, still register the command; defer the actionable resolver error until invocation so one missing config cannot prevent Pi/OMP startup.

- [ ] **Step 5: Run command and full unit tests**

```bash
npx tsx --test test/command-service.test.ts
npm test
npm run typecheck
```

Expected: all tests PASS; no output includes the sentinel secret.

- [ ] **Step 6: Commit the command interface**

```bash
git add src/command-service.ts extensions/index.ts test/command-service.test.ts
git commit -m "Add model config command interface"
```

---

### Task 6: Verify isolated Pi and OMP package loading

**Files:**
- Create: `test/smoke/package-loading.test.ts` or `test/smoke/run-package-loading.mjs`
- Modify: `package.json` scripts if a dedicated `smoke` command is needed.

**Interfaces:**
- Consumes: built package source and installed Pi/OMP CLIs.
- Produces: repeatable isolated smoke command proving native package discovery and a temporary JSON/YAML workflow without touching the real agent directory.

- [ ] **Step 1: Have the Tester agent author the isolated smoke harness**

The harness must create temporary agent directories, write minimal valid Pi and OMP configs, install/link the local package through each runtime's supported local-package path, launch a fresh RPC or print-mode runtime without `--extension`, and query available commands. It must assert `model-config` appears.

For command execution, use temporary profiles only and assert:

- save creates a private snapshot;
- apply changes the temporary active bytes;
- status reports restart required;
- restore returns the original temporary bytes exactly.

Skip a runtime with an explicit diagnostic only when its CLI is absent. In the local release gate, both CLIs must be present.

- [ ] **Step 2: Run the smoke test and observe the intended discovery failure**

Run the new smoke command before adding any missing package/install compatibility changes.

Expected: FAIL at the first unsupported manifest, import, or discovery boundary rather than passing through an explicit extension flag.

- [ ] **Step 3: Make the minimum compatibility corrections**

Correct only evidence-backed issues: manifest path shape, import aliases, peer metadata, loader-compatible source syntax, RPC command output, or local install command. Do not add runtime-specific forks outside `runtime-resolver.ts`, `adapters.ts`, and the extension boundary.

- [ ] **Step 4: Run package and smoke gates**

```bash
npm run check
npm run pack:check
npm run smoke
```

Expected: unit/type gates PASS; package dry-run includes only the allowlist; both isolated runtimes discover and exercise `/model-config`.

- [ ] **Step 5: Commit runtime verification**

```bash
git add package.json package-lock.json extensions src test/smoke
git commit -m "Verify Pi and OMP package loading"
```

---

### Task 7: Run a controlled real-profile preservation test

**Files:**
- No tracked personal profile files.
- Modify production/tests only if the controlled test exposes a reproducible defect; reproduce it with a failing automated test before fixing.

**Interfaces:**
- Consumes: current OMP active config and verified local package.
- Produces: evidence that the user's Codex config returns byte-for-byte after a private Claude profile switch.

- [ ] **Step 1: Record and independently protect the current config**

Use the resolved active config path. Record its SHA-256 and create an out-of-repository recovery copy with mode `0600`. Confirm the copy hash equals the original before invoking the extension.

- [ ] **Step 2: Link/install the local package and save `codex`**

Install the package locally in OMP's user plugin scope, launch a fresh OMP runtime, verify `/model-config`, and run `/model-config save codex`. Confirm the private snapshot hash matches the independently recorded hash.

- [ ] **Step 3: Create a private Claude-based profile**

Copy the active config through `/model-config save claude-test`, edit only the private snapshot through `/model-config edit claude-test`, and select a currently authenticated Claude model. Keep the profile under the private agent directory; do not add it to Git.

- [ ] **Step 4: Apply Claude, verify, and restore Codex**

Apply `claude-test`. Verify the live main model changed, the active file hash matches the profile, and the command printed the restart notice. Apply `codex`; verify the active config hash matches the original and independent backup exactly.

- [ ] **Step 5: Convert any defect into an automated red-green fix**

If any step fails, stop real-profile mutation, restore the independent backup, write the smallest failing automated test, observe it fail, implement the fix, rerun unit/smoke gates, and commit with a focused `Fix ...` message. Do not hide the failure in the release documentation.

No commit is required when the controlled test passes without source changes.

---

### Task 8: Add user documentation, CI, and release metadata

**Files:**
- Create: `README.md`
- Create: `CHANGELOG.md`
- Create: `.github/workflows/ci.yml`
- Modify: `test/package-contract.test.mjs` if documentation/package assertions need extension.

**Interfaces:**
- Consumes: verified command behavior and exact package scripts.
- Produces: public installation/recovery/security documentation and cross-platform release gates.

- [ ] **Step 1: Write failing release-document tests**

Extend `test/package-contract.test.mjs` to require README sections for installation, commands, restart semantics, private storage/security, project-scope limitation, and recovery. Require `CHANGELOG.md` to contain `0.1.0` and the release date. Require CI to invoke `npm ci --ignore-scripts` and `npm run check`.

Run:

```bash
node --test test/package-contract.test.mjs
```

Expected: FAIL because README, changelog, and CI do not exist.

- [ ] **Step 2: Write README and changelog from observed behavior**

README must include:

- `pi install npm:pi-config-profiles` and `omp install pi-config-profiles`;
- the complete command table;
- exact private paths relative to `getAgentDir()`;
- the live-model versus restart-required distinction;
- full-config secret warning;
- project-local override limitation;
- recovery workflow;
- uninstall behavior that preserves private profiles unless the user removes them;
- development and verification commands.

Write `CHANGELOG.md` in Keep a Changelog form with `[0.1.0] - 2026-07-10` and only features/tests actually present.

- [ ] **Step 3: Add cross-platform CI**

Create `.github/workflows/ci.yml` with pull-request and push triggers, a matrix of `ubuntu-latest`, `macos-latest`, and `windows-latest`, Node 20, `npm ci --ignore-scripts`, `npm run check`, and `npm run pack:check`. Run smoke only on a runner where both CLIs are installed explicitly and cache nothing containing user config.

- [ ] **Step 4: Run release-document and package gates**

```bash
node --test test/package-contract.test.mjs
npm run check
npm run pack:check
```

Expected: PASS. Inspect dry-run output and verify no tests, docs/specs, local profiles, logs, backups, or npm credentials enter the tarball beyond the explicit allowlist.

- [ ] **Step 5: Commit documentation and CI**

```bash
git add README.md CHANGELOG.md .github/workflows/ci.yml test/package-contract.test.mjs
git commit -m "Document config profiles and recovery"
```

---

### Task 9: Prepare, publish, and verify version 0.1.0

**Files:**
- Modify tracked files only if release-gate evidence requires a fix.
- External mutations: public GitHub repository, npm package, Git tag.

**Interfaces:**
- Consumes: all green local and controlled-profile gates.
- Produces: public GitHub source, `pi-config-profiles@0.1.0` on npm, pi.dev catalog entry, and `v0.1.0` tag.

- [ ] **Step 1: Run the complete release gate**

```bash
npm run check
npm run smoke
npm run pack:check
npm pack --ignore-scripts
```

Inspect the generated tarball file list and unpack it into a temporary directory. Install from that tarball into isolated Pi and OMP agent directories and rerun command discovery plus save/apply/restore smoke tests. Remove the local tarball after inspection.

- [ ] **Step 2: Recheck npm name and authentication**

```bash
npm view pi-config-profiles name version
npm whoami
```

Expected before first publish: `npm view` returns 404 and `npm whoami` returns the authenticated user's npm identity. If unauthenticated, pause for the user to complete `npm login`; never write a token to the repository.

- [ ] **Step 3: Create and push the public GitHub repository**

Create public `joshwhiteley/pi-config-profiles`, add it as `origin`, and push `main`. Verify the remote commit history contains each green checkpoint and no personal config. Do not squash.

- [ ] **Step 4: Publish npm version 0.1.0**

```bash
npm publish --access public --ignore-scripts
```

Expected: registry accepts `pi-config-profiles@0.1.0`. Record the exact package URL and integrity metadata.

- [ ] **Step 5: Verify registry installation and catalog appearance**

From fresh temporary directories:

```bash
pi install npm:pi-config-profiles@0.1.0
omp install pi-config-profiles@0.1.0
```

Launch each runtime and verify `/model-config`. Read npm metadata and `https://pi.dev/packages/pi-config-profiles`; verify the catalog classifies it as an extension and links npm plus GitHub. Retry catalog reads for propagation, but do not republish the same version.

- [ ] **Step 6: Commit any release-only correction, then tag**

If verification requires source changes, reproduce them with a failing test, bump to `0.1.1`, rerun every release gate, commit `Prepare version 0.1.1 release`, and publish the new version. Never overwrite `0.1.0`.

When `0.1.0` verifies without correction:

```bash
git tag -a v0.1.0 -m "Release 0.1.0"
git push origin v0.1.0
```

- [ ] **Step 7: Final evidence**

Report:

- commit list and tag;
- focused/full test counts and smoke scenarios;
- original and restored Codex config hash equality without exposing the hash if the user prefers it private;
- GitHub URL;
- npm URL and published version;
- pi.dev URL and observed classification;
- any restart still required in the current OMP process.

## Plan self-review record

- **Spec coverage:** Tasks cover package identity, private storage, both adapters, model/thinking preflight, atomic writes, rollback, all commands, no-UI behavior, runtime discovery, real-config preservation, documentation, GitHub, npm, pi.dev, and tagging.
- **No placeholders:** Every task names files, interfaces, test commands, expected failures, implementation boundaries, and commits. Release-time authentication remains an explicit external prerequisite rather than an implementation placeholder.
- **Type consistency:** `RuntimeKind`, `LiveTarget`, `ConfigSnapshot`, `ProfileMetadata`, `ResolvedRuntime`, `LiveRuntime`, `ApplyResult`, and `ModelConfigCommand` have one defining task and identical names in downstream tasks.
