import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const pkg = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);

const directDependencies = {
  dependencies: {
    yaml: "2.9.0",
  },
  devDependencies: {
    "@earendil-works/pi-coding-agent": "0.80.6",
    "@types/node": "26.1.1",
    tsx: "4.23.0",
    typescript: "7.0.2",
  },
};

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
  assert.deepEqual(pkg.dependencies, directDependencies.dependencies);
  assert.deepEqual(pkg.devDependencies, directDependencies.devDependencies);
  assert.equal(pkg.peerDependencies["@earendil-works/pi-coding-agent"], "*");
  assert.deepEqual(pkg.files, [
    "extensions",
    "src",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
  ]);
  assert.equal(pkg.publishConfig.access, "public");
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function releaseArtifact(path) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

function releasedSection(changelog) {
  const heading = "## [0.1.0] - 2026-07-10";
  const start = changelog.indexOf(heading);
  assert.notEqual(start, -1, "CHANGELOG.md must contain the 0.1.0 release heading");
  const following = changelog.slice(start + heading.length);
  const nextRelease = following.indexOf("\n## [");
  return following.slice(0, nextRelease === -1 ? undefined : nextRelease);
}

test("documents installation, every model-config command, recovery, and security limits", async () => {
  const readme = await releaseArtifact("README.md");

  assert.ok(readme.includes("pi install npm:pi-config-profiles"));
  assert.ok(readme.includes("omp install pi-config-profiles"));
  assert.match(readme, /\|\s*Command\s*\|\s*Description\s*\|/i);

  for (const command of [
    "/model-config",
    "/model-config <name>",
    "/model-config save <name>",
    "/model-config update <name>",
    "/model-config edit [name]",
    "/model-config delete <name>",
    "/model-config list",
    "/model-config status",
    "/model-config restore [id]",
    "/model-config path [name]",
    "/model-config help",
  ]) {
    assert.match(
      readme,
      new RegExp(`\\|\\s*\`${escapeRegExp(command)}\`\\s*\\|`, "m"),
      `README command table must document ${command}`,
    );
  }

  for (const privatePath of [
    "getAgentDir()/config-profiles/profiles/",
    "getAgentDir()/config-profiles/recovery/",
    "getAgentDir()/config-profiles/state.json",
  ]) {
    assert.ok(readme.includes(privatePath), `README must document ${privatePath}`);
  }

  assert.match(readme, /live model/i);
  assert.ok(readme.includes("Restart Pi/OMP before relying on other changed settings."));
  assert.match(readme, /full configuration/i);
  assert.match(readme, /secret/i);
  assert.match(readme, /project-local/i);
  assert.match(readme, /recovery/i);
  assert.match(readme, /uninstall[\s\S]{0,300}does not delete[\s\S]{0,300}config-profiles/i);

  for (const command of [
    "npm ci",
    "npm run check",
    "npm run pack:check",
    "npx tsx test/smoke/run-package-loading.mjs",
  ]) {
    assert.ok(readme.includes(command), `README must include the ${command} verification command`);
  }
});

test("records the observed 0.1.0 release in Keep a Changelog form", async () => {
  const changelog = await releaseArtifact("CHANGELOG.md");
  assert.match(changelog, /^# Changelog\s*$/m);
  assert.match(changelog, /^## \[Unreleased\]\s*$/m);
  assert.match(changelog, /^## \[0\.1\.0\] - 2026-07-10\s*$/m);

  const release = releasedSection(changelog);
  assert.match(release, /^### Added\s*$/m);
  assert.match(release, /\/model-config/);
  assert.match(release, /Pi and OMP/i);
  assert.match(release, /profile/i);
  assert.match(release, /recovery/i);

  const claims = release.match(/^- .+$/gm) ?? [];
  assert.ok(claims.length > 0, "the release must contain user-visible observed behavior");
  for (const claim of claims) {
    assert.doesNotMatch(
      claim,
      /\b(encrypt(?:ed|ion)?|cloud|sync(?:ed|ing)?|telemetry|zero[- ]downtime|automatic backup)\b/i,
      "release notes must not claim unobserved capabilities",
    );
  }
});

test("runs a cross-platform release gate without caching private runtime state", async () => {
  const workflow = await releaseArtifact(".github/workflows/ci.yml");

  assert.match(
    workflow,
    /(?:^\s*(?:on|["']on["']):\s*\[[^\]]*\bpush\b[^\]]*\bpull_request\b[^\]]*\]|^\s*(?:on|["']on["']):\s*$[\s\S]*?^\s+push:\s*$[\s\S]*?^\s+pull_request:\s*$)/m,
  );
  assert.match(workflow, /matrix:/);
  assert.match(workflow, /ubuntu-latest/);
  assert.match(workflow, /macos-latest/);
  assert.match(workflow, /windows-latest/);
  assert.match(
    workflow,
    /(?:node:\s*\[\s*20\s*\]|node-version:\s*20\b)/,
    "the CI matrix must exercise Node 20",
  );

  assert.doesNotMatch(
    workflow,
    /(?:cache-dependency-path|path|key):[^\n]*(?:\.pi|\.omp|config-profiles|PI_CODING_AGENT_DIR)/i,
    "CI must not cache agent configuration, profiles, recovery files, or credentials",
  );

  if (/npm run smoke/.test(workflow)) {
    assert.match(
      workflow,
      /(?:npm install -g|brew install|choco install)[^\n]*(?:\bpi\b|omp)/i,
      "a smoke job must install the required CLI binaries explicitly",
    );
    assert.match(workflow, /\bpi\s+--version\b/);
    assert.match(workflow, /\bomp\s+--version\b/);
  }
});

test("keeps release tarballs free of tests, local state, diagnostics, and credentials", () => {
  const allowed = new Set(["extensions", "src", "README.md", "CHANGELOG.md", "LICENSE"]);
  assert.equal(pkg.files.every((entry) => allowed.has(entry)), true);

  for (const forbidden of [
    "test",
    "tests",
    "spec",
    "specs",
    ".superpowers",
    ".rpiv",
    ".pi",
    ".omp",
    "profiles",
    "config-profiles",
    "logs",
    "backups",
    ".npmrc",
    "npmrc",
  ]) {
    assert.equal(
      pkg.files.some((entry) => entry === forbidden || entry.startsWith(`${forbidden}/`)),
      false,
      `tarball allowlist must exclude ${forbidden}`,
    );
  }
});
