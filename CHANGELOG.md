# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-07-10

### Added

- Added the `/model-config` command for saving, updating, editing, listing, applying, and deleting private full-configuration profiles in Pi and OMP.
- Added transaction-backed profile apply with immutable recovery creation, exact active-file restoration, live model and thinking updates, applied-state tracking, and separately reported compensation failures.
- Added direct and picker-based recovery restore while retaining the source recovery and creating a recovery for the displaced active configuration.
- Added metadata-only status and path output, headless direct commands, interactive pickers, edit validation, and delete confirmation.
- Added fixed error stages and secret-redaction coverage for configuration, credentials, live-runtime errors, filesystem errors, and hostile model objects.
- Added isolated real-CLI package-loading tests for Pi and OMP, including native command discovery, private profile storage, recovery restore, serialized command dispatch, bounded child shutdown, and subprocess transcript redaction.
- Added cross-platform Node 20 CI gates for type checking, unit tests, and package allowlist verification.
