# pi-config-profiles

Save complete [Pi](https://github.com/badlogic/pi-mono) and [OMP](https://github.com/can1357/oh-my-pi) configurations as named profiles, then switch between them with `/model-config`.

Profiles capture the full configuration, including the default model, provider settings, and any other values in the active config file.

## Install

```sh
# Pi
pi install npm:pi-config-profiles

# OMP
omp install pi-config-profiles
```

The package registers `/model-config` automatically. It does not run installation scripts.

## Examples

### Save and switch profiles

```text
/model-config save daily
/model-config save deep-reasoning

/model-config daily
```

Saving creates a new profile and refuses to overwrite one. Use `update` when you want to replace it:

```text
/model-config update daily
```

### Check the active configuration

```text
/model-config list
/model-config status
```

`status` reports the runtime, active config path, matching profile, live model, and on-disk default model.

### Edit and recover

```text
/model-config edit daily
/model-config restore
```

`edit` opens the profile in your editor. `restore` opens the recovery picker. You can also restore a known entry without interactive UI:

```text
/model-config restore <id>
```

## Command reference

| Command | Description |
| --- | --- |
| `/model-config` | Pick and apply a saved profile |
| `/model-config <name>` | Apply a profile directly |
| `/model-config save <name>` | Save the active configuration |
| `/model-config update <name>` | Replace an existing profile |
| `/model-config edit [name]` | Edit the active configuration or a profile |
| `/model-config delete <name>` | Confirm and delete a profile |
| `/model-config list` | List saved profiles |
| `/model-config status` | Show the active configuration and model |
| `/model-config restore [id]` | Pick or directly restore a recovery |
| `/model-config path [name]` | Print an active or saved config path |
| `/model-config help` | Show command usage |

Profile names may contain letters, numbers, `.`, `_`, and `-`. They must start with a letter or number and cannot exceed 64 characters.

Applying a profile replaces the full active configuration on disk. Pi and OMP update the live model and supported thinking level during the current session. Restart Pi/OMP before relying on other changed settings.

## Storage and security

The extension stores private data in three locations:

```text
getAgentDir()/config-profiles/profiles/
getAgentDir()/config-profiles/recovery/
getAgentDir()/config-profiles/state.json
```

On POSIX systems, it creates managed directories with mode `0700` and files with mode `0600`. It rejects symbolic links and non-regular managed files at storage boundaries.

Profiles are plaintext copies of your complete configuration. They may contain API keys, tokens, or other secrets. Do not publish, attach, or commit the `config-profiles` directory.

The extension manages `settings.json` for Pi and exactly one of `config.yml` or `config.yaml` for OMP. It does not switch project-local configuration overrides.

Uninstalling the package does not delete `getAgentDir()/config-profiles/`. Remove that directory yourself only after keeping any profiles or recovery entries you still need.

## Development

Requires Node.js 20 or newer.

```sh
npm ci
npm run check
npm run pack:check
```

If both Pi and OMP are installed locally, run the isolated package-loading smoke test:

```sh
npm run smoke
# Equivalent direct harness command:
npx tsx test/smoke/run-package-loading.mjs
```

## License

[MIT](LICENSE)
