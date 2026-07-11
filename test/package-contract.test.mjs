import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const unitTestFiles = [
  "test/package-contract.test.mjs",
  "test/atomic-write.test.ts",
  "test/profile-store.test.ts",
  "test/runtime-resolver.test.ts",
  "test/adapters.test.ts",
  "test/transaction.test.ts",
  "test/command-service.test.ts",
];

function npmPackInvocation(platform, commandProcessor) {
  if (platform === "win32") {
    return {
      command: commandProcessor || "cmd.exe",
      args: ["/d", "/s", "/c", "npm.cmd pack --dry-run --json"],
      shell: false,
    };
  }
  return {
    command: "npm",
    args: ["pack", "--dry-run", "--json"],
    shell: false,
  };
}

async function packedFiles() {
  const invocation = npmPackInvocation(process.platform, process.env.ComSpec);
  return new Promise((resolvePackedFiles, rejectPackedFiles) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: projectRoot,
      shell: invocation.shell,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", rejectPackedFiles);
    child.once("close", (code) => {
      if (code !== 0) {
        rejectPackedFiles(new Error(`npm pack --dry-run --json exited ${code}: ${stderr}`));
        return;
      }
      try {
        const packed = JSON.parse(stdout);
        assert.equal(packed.length, 1, "npm pack must report exactly one tarball manifest");
        resolvePackedFiles(packed[0].files.map(({ path }) => path));
      } catch (error) {
        rejectPackedFiles(error);
      }
    });
  });
}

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

test("runs an explicit unit-only test command and keeps check scoped to typecheck plus units", () => {
  assert.equal(
    pkg.scripts.test,
    `tsx --test ${unitTestFiles.join(" ")}`,
    "npm test must name every unit file and must not auto-discover smoke tests",
  );
  assert.equal(pkg.scripts.check, "npm run typecheck && npm test");
  assert.doesNotMatch(pkg.scripts.test, /(?:^|\s)test\/smoke(?:\/|\s|$)/);
});

test("exposes the isolated real-runtime smoke as an opt-in command", () => {
  assert.equal(pkg.scripts.smoke, "tsx test/smoke/run-package-loading.mjs");
});

test("constructs a cmd-mediated Windows npm dry-run without shell execution", () => {
  assert.deepEqual(npmPackInvocation("linux"), {
    command: "npm",
    args: ["pack", "--dry-run", "--json"],
    shell: false,
  });

  for (const commandProcessor of ["C:\\Windows\\System32\\cmd.exe", undefined]) {
    assert.deepEqual(
      npmPackInvocation("win32", commandProcessor),
      {
        command: commandProcessor ?? "cmd.exe",
        args: ["/d", "/s", "/c", "npm.cmd pack --dry-run --json"],
        shell: false,
      },
      "Windows must invoke npm.cmd through ComSpec/cmd.exe with fixed arguments rather than directly spawning npm.cmd",
    );
  }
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

  for (const command of [
    "npm ci --ignore-scripts",
    "npm run check",
    "npm run pack:check",
  ]) {
    assert.match(
      workflow,
      new RegExp(`^\\s*run:\\s*${escapeRegExp(command)}\\s*$`, "m"),
      `CI must invoke ${command} literally`,
    );
  }

  assert.doesNotMatch(
    workflow,
    /(?:cache-dependency-path|path|key):[^\n]*(?:\.pi|\.omp|config-profiles|PI_CODING_AGENT_DIR)/i,
    "CI must not cache agent configuration, profiles, recovery files, or credentials",
  );

  assert.doesNotMatch(
    workflow,
    /\bnpm\s+run\s+smoke\b/,
    "CI must not run the real-runtime smoke until it can install both CLIs explicitly",
  );
});

test("publishes only the actual public tarball allowlist", async () => {
  const allowedRoots = new Set(["extensions", "src", "README.md", "CHANGELOG.md", "LICENSE"]);
  assert.equal(pkg.files.every((entry) => allowedRoots.has(entry)), true);

  const files = await packedFiles();
  const expected = [
    "CHANGELOG.md",
    "LICENSE",
    "README.md",
    "extensions/index.ts",
    "extensions/public-api.d.ts",
    "extensions/public-api.js",
    "package.json",
    "src/adapters.ts",
    "src/atomic-write.ts",
    "src/command-service.ts",
    "src/profile-store.ts",
    "src/runtime-resolver.ts",
    "src/transaction.ts",
    "src/types.ts",
  ];
  assert.deepEqual([...files].sort(), [...expected].sort());

  for (const path of files) {
    assert.doesNotMatch(
      path,
      /(?:^|\/)(?:test|tests|spec|specs|\.superpowers|\.rpiv|\.pi|\.omp|profiles|config-profiles|logs?|backups?)(?:\/|$)|(?:^|\/)(?:\.npmrc|npmrc|auth\.json|credentials?)(?:$|\/)/i,
      `published tarball must exclude local state, diagnostics, tests, and credentials: ${path}`,
    );
  }
});
