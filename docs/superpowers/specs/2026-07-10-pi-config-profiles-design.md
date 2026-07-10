# Pi Config Profiles Design

**Date:** 2026-07-10  
**Package:** `pi-config-profiles`  
**Repository:** `joshwhiteley/pi-config-profiles`  
**Initial release:** `0.1.0`

## Goal

Build and publish a Pi extension that lets a user save, edit, select, apply, and recover complete user-level Pi or OMP configuration snapshots. The main command is `/model-config`. Profiles remain private on the user's machine. The npm package contains the extension and documentation, not user configuration.

The package must support both runtimes:

- OMP configuration in the active agent directory's `config.yml` or `config.yaml`
- Pi configuration in the active agent directory's `settings.json`

Publishing the npm package with the `pi-package` keyword makes it eligible for the package catalog at `https://pi.dev/packages`.

## Confirmed decisions

- Publish a normal public npm package and public GitHub repository.
- Use the package name `pi-config-profiles` and command name `/model-config`.
- Store complete config-file snapshots rather than selected model-routing fields.
- Keep profiles private and user-managed. Bundled examples may show structure but must not contain personal values.
- Support OMP and Pi in the initial release.
- Use runtime adapters over direct file snapshots. Do not depend on non-public runtime Settings implementations.
- Switch the current session's main model and thinking level when a profile is applied.
- Report that a process restart is required before other changed settings can be trusted.
- Use the Pi/OMP editor UI for manual editing; Ctrl+G can invoke the runtime-configured external editor.
- Show an interactive picker when `/model-config` has no arguments.
- Create regular local Git commits for each tested implementation slice. Commits use the user's configured Git identity and contain no AI attribution or co-author trailers.

## Runtime constraint

Pi and OMP expose public APIs for changing the current model and thinking level. They do not expose a public API that reconstructs the process-wide Settings singleton after another process or extension replaces the complete config file. `ctx.reload()` reloads session and extension resources, but it does not provide the required full settings reinitialization.

The apply contract must reflect that limitation:

1. The extension applies the complete profile to disk.
2. It changes the current session's main model and thinking level through public APIs.
3. It tells the user to restart Pi or OMP before relying on advisor state, role routing, provider concurrency, retry behavior, UI settings, or any other changed field.

The extension must not claim that `ctx.reload()` activates a complete profile. V1 will not spawn or replace the user's terminal process.

## Architecture

### Extension entrypoint

The extension entrypoint registers `/model-config`, argument completions, and the no-argument picker. It delegates storage and mutation to separate modules. Command handlers contain no direct file-format logic.

The package declares the same entrypoint in both manifests:

```json
{
  "pi": {
    "extensions": ["./extensions/index.ts"]
  },
  "omp": {
    "extensions": ["./extensions/index.ts"]
  }
}
```

The extension imports public types from `@earendil-works/pi-coding-agent`. OMP's compatibility layer maps those imports to its bundled API.

### Runtime resolver

The resolver calls the runtime-exported `getAgentDir()` so custom `PI_CODING_AGENT_DIR` values and OMP named-profile directories remain effective. It does not hard-code `~/.pi` or `~/.omp`.

Within the resolved agent directory:

- `config.yml` identifies OMP YAML configuration.
- `config.yaml` identifies OMP YAML configuration.
- `settings.json` identifies Pi JSON configuration.

The resolver rejects these states without mutation:

- no supported config file exists;
- both OMP YAML names exist;
- Pi and OMP config files coexist in the same active agent directory.

The error names the paths it inspected and gives a recovery action. It never includes file contents.

### Runtime adapters

Both adapters implement one internal contract:

- identify the runtime and file extension;
- parse config text;
- require an object at the document root;
- validate runtime-specific fields needed for a live switch;
- derive the default live model and thinking level;
- preserve existing source text when copying a config or profile;
- preserve editor-provided text exactly after validation rather than normalizing or reserializing it.

The OMP adapter derives the live target from `modelRoles.default`. It recognizes documented thinking suffixes and falls back to `defaultThinkingLevel` when the role value does not include one.

The Pi adapter derives the live target from `defaultProvider`, `defaultModel`, and `defaultThinkingLevel`.

When a config omits a complete live target, profile metadata supplies the model and thinking level observed when the user saved or updated the profile. A profile that has neither a complete config target nor captured live metadata cannot be applied because V1 promises an immediate live switch.

### Profile store

Private state lives under the active agent directory:

```text
<agent-dir>/config-profiles/
├── state.json
├── profiles/
│   └── <safe-name>/
│       ├── metadata.json
│       └── config.yml | config.yaml | settings.json
└── recovery/
    └── <timestamp>-<id>/
        ├── metadata.json
        └── config.yml | config.yaml | settings.json
```

The store creates directories with mode `0700` and files with mode `0600` where the platform supports POSIX permissions. Windows tests verify correct behavior without asserting unsupported permission bits.

Profile metadata contains:

- schema version;
- display name and normalized storage name;
- runtime identifier;
- creation and update timestamps;
- config SHA-256;
- captured live model provider and ID;
- captured live thinking level.

Metadata never contains config text, auth values, environment variables, or provider tokens.

Names must start with an alphanumeric character, contain only alphanumeric characters, dots, underscores, or hyphens, and remain at most 64 characters. Command words are reserved. The normalized storage path cannot differ only by a traversal or separator sequence.

The store compares the active file hash with the last applied profile hash. It reports an exact match as active and a changed file as modified. It does not label a file active based only on the last requested profile name.

Profiles remain runtime-specific. A Pi snapshot cannot be applied in OMP, and an OMP snapshot cannot be applied in Pi.

### Recovery storage

Before the first profile apply or active-file edit, the extension creates an immutable initial recovery snapshot. Every later operation that can change the active config creates another recovery snapshot before replacement.

V1 never deletes recovery snapshots automatically. Config files are small, and automatic retention could remove the user's only known-good file. `/model-config restore` makes the copies actionable without requiring manual file operations.

## Transaction model

Profile application, active-file editing, and recovery restoration use one transaction engine.

### Preflight

Before any write, the engine:

1. reads the active bytes and file mode;
2. parses and validates the candidate config;
3. derives the candidate live model and thinking level;
4. resolves the model against the runtime's available models;
5. verifies that the model has usable authentication through the public model registry;
6. captures the current live model and thinking level.

Any preflight failure leaves disk and live state unchanged.

### Commit sequence

After preflight succeeds, the engine:

1. writes the recovery snapshot and metadata;
2. writes the candidate config to a temporary file in the active config directory;
3. flushes and closes the temporary file;
4. applies the original active-file mode to the temporary file where supported;
5. renames the temporary file over the active config atomically;
6. changes the current live model;
7. changes the current live thinking level;
8. records the applied profile name and hash in `state.json`;
9. reports success and the restart requirement.

The implementation must not write a temporary file to another filesystem because cross-filesystem rename is not atomic.

### Rollback

If a failure occurs after active-file replacement, the engine attempts to:

1. restore the exact prior active bytes and mode through the same atomic-write mechanism;
2. restore the prior live model;
3. restore the prior thinking level;
4. preserve the recovery snapshot and failed-operation evidence metadata.

The user-facing error separates the primary failure from any rollback failure. It includes recovery paths but no config content.

## Command interface

| Command | Behavior |
|---|---|
| `/model-config` | Open an interactive profile picker. |
| `/model-config <name>` | Apply a profile directly. |
| `/model-config save <name>` | Save the active user config as a new profile; refuse an existing name. |
| `/model-config update <name>` | Replace an existing profile from the active config. |
| `/model-config edit` | Edit the active config through `ctx.ui.editor`, then validate and apply transactionally. |
| `/model-config edit <name>` | Edit and validate a saved profile without changing the active config. |
| `/model-config list` | Print profiles in a non-secret text format. |
| `/model-config status` | Print runtime, managed path, active or modified state, live model, and on-disk default. |
| `/model-config delete <name>` | Confirm and remove a saved profile; keep recovery snapshots. |
| `/model-config restore` | Open an interactive recovery picker. |
| `/model-config restore <backup-id>` | Restore one recovery snapshot transactionally. |
| `/model-config path [name]` | Print the active config, profile, or recovery path. |
| `/model-config help` | Print syntax and restart semantics. |

The direct profile-name form remains the fast path. Argument completions include profile names and subcommands.

`save` never overwrites. The user must run `update` to replace a snapshot. `delete` requires confirmation when UI is available and refuses to run without an explicit name.

When UI is unavailable:

- direct apply, save, update, list, status, path, and named restore work;
- the no-argument picker, editor, confirmation, and interactive restore return actionable usage instead of waiting for unavailable UI.

The editor receives the current text. Cancellation changes nothing. Invalid YAML or JSON remains in the editor for correction when the UI API permits another pass; otherwise the command reports the parse location and leaves the file unchanged. Errors must not echo whole lines because those lines may contain secrets.

## Security and privacy

Pi and OMP extensions run with the user's permissions. This package narrows its own behavior:

- It only reads and writes the resolved user config and its private profile root.
- It rejects path traversal in names and validates every derived path remains under the profile root.
- It never shells out to parse, copy, or replace config files.
- It does not launch an editor process itself.
- It writes no config content to logs, metadata, status output, errors, npm artifacts, or Git history.
- It includes no lifecycle scripts.
- It pins direct runtime dependencies.
- It preserves file permissions and uses private permissions for snapshots.
- It performs same-directory atomic replacement and keeps recovery copies.

The README must warn that full profiles can contain credentials if the user puts credentials in the runtime config. Users should treat the private profile directory like the active config file.

## Scope

V1 manages the active user-level config returned by `getAgentDir()`. It does not snapshot project-local `.pi/settings.json`, project `.omp` configuration, auth databases, environment files, model caches, or provider credential stores.

Project-local settings may override the applied user profile. `status` prints the exact managed file and documents this limitation.

## Test strategy

Implementation follows red-green-refactor. Each production behavior starts with a focused failing test and lands in a green commit.

### Runtime resolution tests

- Resolve Pi JSON and both OMP YAML names.
- Respect a custom agent directory.
- Reject missing and ambiguous files.
- Keep OMP named-profile paths isolated through the active agent directory.

### Adapter tests

- Parse valid YAML and JSON object roots.
- Reject invalid syntax and non-object roots.
- Derive runtime defaults and thinking levels.
- Use captured live metadata when config defaults are incomplete.
- Reject a profile without any usable live target.
- Preserve source bytes for unchanged snapshots.

### Store tests

- Validate safe names and reserved words.
- Save, refuse overwrite, update, list, and delete.
- Keep Pi and OMP profiles separated.
- Detect exact and modified active files by hash.
- Apply private permissions where supported.
- Keep config text out of metadata.

### Transaction tests

Inject failures at each boundary and verify invariants:

- parse failure produces no write;
- unavailable model or missing auth produces no write;
- recovery completes before active replacement;
- temporary and active paths share a directory;
- successful apply switches live model and thinking;
- config-write failure leaves live state unchanged;
- model-switch failure restores disk and live state;
- thinking-switch failure restores disk and live state;
- state-write failure restores disk and live state;
- recovery restore creates a new recovery point.

### Command tests

- Parse every command form and direct profile name.
- Complete subcommands and profile names.
- Exercise picker selection and cancellation.
- Exercise editor cancellation, invalid input, and valid input.
- Enforce no-UI behavior.
- Confirm deletion and recovery behavior.
- Assert outputs and errors do not contain seeded secret values.

### Package and runtime smoke tests

- Type-check and run the focused suite.
- Run `npm pack --dry-run` and inspect the file list.
- Install or link the package into isolated Pi and OMP agent directories.
- Start fresh runtimes without an explicit extension flag and verify `/model-config` discovery.
- Run temporary save, apply, edit, status, and restore flows in JSON and YAML.

The final controlled OMP test protects the user's current configuration:

1. Record the original active config SHA-256.
2. Save it as the local `codex` profile before any switch.
3. Create a private Claude-based test profile without committing or publishing it.
4. Apply the Claude profile and verify the live model and active-file hash.
5. Restore `codex`.
6. Verify the active config SHA-256 matches the original exactly.

## Package and release

`package.json` will include:

- `name: "pi-config-profiles"`;
- `version: "0.1.0"`;
- `type: "module"`;
- MIT license;
- public repository, homepage, and issue URLs;
- `pi-package`, Pi, OMP, config, and profile keywords;
- both Pi and OMP extension manifests;
- a broad public peer dependency on `@earendil-works/pi-coding-agent` as required by Pi package guidance;
- an exact YAML runtime dependency;
- an explicit `files` allowlist;
- `publishConfig.access: "public"`;
- no install, postinstall, or prepare script.

The repository will run type checks and tests in CI. Cross-platform tests cover Linux, macOS, and Windows where file and permission behavior differs.

Release sequence:

1. Pass tests, type checks, runtime smoke tests, and package inspection.
2. Create public `joshwhiteley/pi-config-profiles`.
3. Push the verified commit history.
4. Authenticate npm without storing a token in the repository.
5. Publish `pi-config-profiles@0.1.0` publicly.
6. Verify npm metadata, tarball contents, and registry installation.
7. Verify `https://pi.dev/packages/pi-config-profiles` appears and identifies the package as an extension.
8. Create and push `v0.1.0` after registry verification.

The package name was unclaimed when checked on 2026-07-10. Availability must be checked again before publication.

## Commit checkpoints

The implementation uses these local green checkpoints unless code evidence justifies a smaller split:

1. `Add approved config-profile design`
2. `Initialize Pi config profiles package`
3. `Add private profile storage`
4. `Add Pi and OMP config adapters`
5. `Add transactional profile switching`
6. `Add model config command interface`
7. `Verify Pi and OMP package loading`
8. `Document config profiles and recovery`
9. `Prepare version 0.1.0 release`

Each commit must pass the tests for its behavior. No commit contains a deliberately failing suite. The final documentation and release metadata follow working smoke-tested behavior.

## Acceptance criteria

The work is complete when:

- a user can install the package from npm in Pi and OMP;
- `/model-config` appears after a normal package install;
- the picker and direct profile form work;
- save, update, edit, list, status, delete, path, and restore behave as specified;
- invalid or unauthenticated profiles do not mutate disk or live state;
- every active change creates a recovery point and uses atomic replacement;
- applying a profile switches the live main model and thinking level;
- the command states that other fields require a restart;
- personal configs remain outside npm, GitHub, logs, errors, and metadata;
- the user's original Codex config restores byte-for-byte after the controlled Claude test;
- the public GitHub repository contains the incremental commit history;
- npm serves `pi-config-profiles@0.1.0` with the intended files;
- pi.dev lists the package as an extension;
- the `v0.1.0` tag points at the verified release commit.

## Non-goals

- Syncing profiles across machines.
- Bundling personal profiles.
- Project-local settings profiles.
- Automatic recovery pruning.
- Relaunching Pi or OMP.
- Managing credentials outside the selected settings file.
- Supporting Claude Code, Codex CLI, or other harnesses in V1.
- Replacing the existing `pi-model-profiles` package, whose agent-frontmatter scope differs from this package.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| A full config contains secrets. | Private permissions, no content in metadata/output/logs, explicit README warning, profiles excluded from package artifacts. |
| An interrupted write corrupts the active config. | Same-directory temporary file, flush, atomic rename, and pre-write recovery snapshot. |
| A live model cannot be selected. | Resolve model and authentication before the first write. |
| A later live step fails. | Restore exact disk bytes and previous live model/thinking; preserve recovery evidence. |
| Users assume all settings changed immediately. | Do not call reload; report the exact live subset and require restart for the rest. |
| Project settings override the user profile. | Manage user scope only and print the exact managed path in status and success output. |
| Runtime APIs diverge. | Keep format and path behavior behind adapters; depend on public extension APIs only. |
| npm publication exposes unintended files. | Explicit files allowlist plus tarball inspection before publish. |
| The npm name is claimed before release. | Recheck availability at the release gate and stop before renaming or publishing under another name. |
