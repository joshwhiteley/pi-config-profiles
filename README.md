# pi-config-profiles

`pi-config-profiles` saves and switches full Pi and OMP configuration snapshots through `/model-config`.

## Install

Install the package for Pi:

```sh
pi install npm:pi-config-profiles
```

Install it for OMP:

```sh
omp install pi-config-profiles
```

Both installers discover the package extension from its manifest. The package has no installation lifecycle scripts.

## Commands

Profile and recovery names are single, unquoted arguments. Profile names may contain letters, numbers, `.`, `_`, and `-`, must start with a letter or number, and may be at most 64 characters. Reserved command names cannot be profile names. Quoted names and extra arguments are rejected.

| Command | Description |
| --- | --- |
| `/model-config` | Open the saved-profile picker and apply the selected profile. Requires interactive UI. |
| `/model-config <name>` | Apply a saved profile directly. |
| `/model-config save <name>` | Save the active full configuration as a new profile. Refuses to overwrite an existing profile. |
| `/model-config update <name>` | Replace an existing saved profile with the active full configuration. |
| `/model-config edit [name]` | Open an editor for the active configuration, or for the named saved profile. An active edit is validated and applied transactionally. A saved-profile edit updates storage without applying it. Requires interactive UI. |
| `/model-config delete <name>` | Confirm and delete a saved profile. Requires interactive UI. |
| `/model-config list` | List saved profile names. |
| `/model-config status` | Report the runtime, active path, saved-profile match or modified state, current live model, and on-disk default model. |
| `/model-config restore [id]` | Restore a recovery directly by ID, or select one from the recovery picker. The picker requires interactive UI. |
| `/model-config path [name]` | Print the active configuration path, or the named profile's stored configuration path. |
| `/model-config help` | Print command usage. |

Direct apply, save, update, list, status, path, and direct restore work without interactive UI. Editor, delete confirmation, and picker forms return guidance when UI is unavailable.

## Live settings and restart behavior

An apply replaces the full active configuration on disk. Pi or OMP updates the main live model and supported thinking level during the current session. Other settings in the snapshot may not take effect in that running process.

Successful apply, restore, active edit, and status output includes:

```text
Restart Pi/OMP before relying on other changed settings.
```

Restart the runtime before depending on settings outside the reported live model subset.

## Private storage and secrets

The extension stores data below the active runtime directory returned by `getAgentDir()`:

- `getAgentDir()/config-profiles/profiles/` contains saved profiles.
- `getAgentDir()/config-profiles/recovery/` contains immutable recovery entries.
- `getAgentDir()/config-profiles/state.json` records the latest applied profile or recovery state.

On POSIX systems, managed directories use mode `0700` and managed files use mode `0600`. The store rejects symbolic links and non-regular managed files at its file boundaries.

A profile is a full configuration snapshot. If the active configuration contains an API key, credential, token, or another secret, the saved profile and recovery can contain that value in plaintext. File permissions limit local access; the package does not encrypt profile contents. Do not publish, attach, or commit `config-profiles` data.

Command output contains profile metadata, live targets, recovery IDs, and paths. It does not print saved configuration text. Dependency failures are mapped to fixed command or transaction stages so raw dependency errors do not disclose configuration contents.

## Runtime and project scope

The extension manages the supported agent-directory configuration selected from `getAgentDir()`:

- Pi: `settings.json`
- OMP: exactly one of `config.yml` or `config.yaml`

It does not resolve or switch project-local configuration overrides. A missing agent-directory configuration or multiple supported agent-directory files produces a command-time diagnostic while `/model-config` remains registered.

## Recovery and restore

Before replacing the active file, an apply appends a recovery containing the displaced bytes and metadata. Recovery entries remain available after successful applies, failed applies, and restores.

List or choose a recovery with:

```text
/model-config restore
```

Restore a known recovery without a picker with:

```text
/model-config restore <id>
```

Restore uses the same transaction path as profile apply: it preserves a new recovery of the displaced active file, replaces the active bytes, updates the live model subset, and compensates disk, live, and applied state if a later step fails.

## Uninstall and stored data

Uninstalling the package removes the installed extension but does not delete `getAgentDir()/config-profiles/`. Saved profiles, recovery entries, and applied state remain until you remove that directory yourself. Review its contents and retain any recovery you still need before deleting it.

## Development and verification

Install the pinned development dependencies:

```sh
npm ci
```

Run the CI-safe typecheck and unit-test gate. The command names each unit test explicitly and does not start the real Pi/OMP smoke:

```sh
npm run check
```

Inspect the publish allowlist with a package dry run:

```sh
npm run pack:check
```

Run the opt-in isolated package-loading smoke when both `pi` and `omp` are installed locally:

```sh
npm run smoke
```

The smoke script runs the following harness:

```sh
npx tsx test/smoke/run-package-loading.mjs
```

The harness creates temporary homes, agent directories, and project directories. It installs or links the local package into those fixtures, exercises both real CLIs without `--extension`, and removes the temporary root when complete. CI does not run this gate because its runners do not explicitly install and verify both CLIs.
