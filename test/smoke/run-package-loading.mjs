import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const syntheticSecret = "SMOKE_SYNTHETIC_SECRET_MUST_NOT_APPEAR";
const syntheticApiKey = "SMOKE_SYNTHETIC_API_KEY";
const rpcTimeoutMs = 20_000;

const runtimeSpecs = {
  pi: {
    executable: "pi",
    configName: "settings.json",
    discoveryCommand: "get_commands",
    installArgs: (source) => ["install", source, "--local", "--approve"],
    rpcArgs: () => [
      "--mode",
      "rpc",
      "--no-session",
      "--approve",
      "--provider",
      "openai",
      "--model",
      "gpt-4o-mini",
      "--thinking",
      "low",
      "--api-key",
      syntheticApiKey,
    ],
    configText: (label) =>
      `${JSON.stringify(
        {
          defaultProvider: "openai",
          defaultModel: "gpt-4o-mini",
          defaultThinkingLevel: "low",
          label,
          syntheticSecret,
        },
        null,
        2,
      )}\n`,
  },
  omp: {
    executable: "omp",
    configName: "config.yml",
    discoveryCommand: "get_available_commands",
    installArgs: (source) => ["plugin", "link", source, "--scope", "project"],
    rpcArgs: () => [
      "--mode",
      "rpc",
      "--no-session",
      "--model",
      "openai/gpt-4o-mini",
      "--thinking",
      "low",
      "--api-key",
      syntheticApiKey,
    ],
    configText: (label) =>
      [
        "modelRoles:",
        "  default: openai/gpt-4o-mini:low",
        `label: ${label}`,
        `syntheticSecret: ${syntheticSecret}`,
        "",
      ].join("\n"),
  },
};

function isolatedEnvironment(home, agentDir) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    LOGNAME: "package-loading-smoke",
    USER: "package-loading-smoke",
    LANG: "C",
    LC_ALL: "C",
    NO_COLOR: "1",
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
  };
}

function textLeaves(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textLeaves);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(textLeaves);
  }
  return [];
}

function diagnostic(label, stdout, stderr) {
  return `${label}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
}

async function runProcess(command, args, { cwd, env, label }) {
  return new Promise((resolveProcess, rejectProcess) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      fn(value);
    };
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish(rejectProcess, new Error(`${label} exceeded ${rpcTimeoutMs}ms`));
    }, rpcTimeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      if (error && typeof error === "object" && error.code === "ENOENT") {
        finish(resolveProcess, { missing: true, stdout, stderr });
        return;
      }
      finish(rejectProcess, error);
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        finish(resolveProcess, { missing: false, stdout, stderr });
        return;
      }
      finish(
        rejectProcess,
        new Error(
          `${label} exited with ${code === null ? `signal ${signal}` : `code ${code}`}. ${diagnostic(label, stdout, stderr)}`,
        ),
      );
    });
  });
}

class RpcRuntime {
  constructor(child, label) {
    this.child = child;
    this.label = label;
    this.frames = [];
    this.stderr = "";
    this.pending = [];
    this.partial = "";
    this.closed = undefined;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.readChunk(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    child.once("error", (error) => this.fail(error));
    child.once("close", (code, signal) => {
      this.closed = { code, signal };
      this.fail(
        new Error(
          `${this.label} closed with ${code === null ? `signal ${signal}` : `code ${code}`}. stderr:\n${this.stderr}`,
        ),
      );
    });
  }

  static async start(command, args, { cwd, env, label }) {
    return new Promise((resolveRuntime, rejectRuntime) => {
      const child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let settled = false;
      const timeout = setTimeout(() => {
        child.kill("SIGTERM");
        if (!settled) {
          settled = true;
          rejectRuntime(new Error(`${label} did not start within ${rpcTimeoutMs}ms`));
        }
      }, rpcTimeoutMs);
      child.once("error", (error) => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        rejectRuntime(error);
      });
      child.once("spawn", () => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        resolveRuntime(new RpcRuntime(child, label));
      });
    });
  }

  readChunk(chunk) {
    this.partial += chunk;
    for (;;) {
      const lineEnd = this.partial.indexOf("\n");
      if (lineEnd < 0) return;
      const line = this.partial.slice(0, lineEnd);
      this.partial = this.partial.slice(lineEnd + 1);
      if (line.length === 0) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        this.fail(new Error(`${this.label} emitted non-JSON RPC output: ${line}`));
        return;
      }
      this.frames.push(frame);
      if (frame.type === "extension_ui_request" && frame.method === "select") {
        const selected = Array.isArray(frame.options) ? frame.options[0] : undefined;
        if (typeof selected === "string") {
          this.send({ type: "extension_ui_response", id: frame.id, value: selected });
        }
      }
      this.resolvePending(frame);
    }
  }

  send(command) {
    assert.equal(this.closed, undefined, `${this.label} must remain running while receiving RPC input`);
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  waitFor(predicate, description) {
    const existing = this.frames.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        this.pending = this.pending.filter((pending) => pending !== entry);
        rejectFrame(
          new Error(
            `${this.label} did not emit ${description} within ${rpcTimeoutMs}ms. stderr:\n${this.stderr}`,
          ),
        );
      }, rpcTimeoutMs);
      const entry = {
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolveFrame(frame);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectFrame(error);
        },
      };
      this.pending.push(entry);
    });
  }

  resolvePending(frame) {
    for (const pending of [...this.pending]) {
      if (!pending.predicate(frame)) continue;
      this.pending = this.pending.filter((entry) => entry !== pending);
      pending.resolve(frame);
    }
  }

  fail(error) {
    for (const pending of this.pending) pending.reject(error);
    this.pending = [];
  }

  async request(command) {
    const response = this.waitFor(
      (frame) => frame.type === "response" && frame.id === command.id,
      `response for ${command.type}`,
    );
    this.send(command);
    return response;
  }

  async invokeSlash(commandText, expectedText) {
    const start = this.frames.length;
    const id = `command-${start}`;
    const response = await this.request({ id, type: "prompt", message: commandText });
    assert.equal(response.success, true, `${this.label} must accept ${commandText}`);
    await this.waitFor(
      (frame) =>
        this.frames.indexOf(frame) >= start && textLeaves(frame).some((text) => text.includes(expectedText)),
      `visible output containing ${expectedText}`,
    );
    return this.frames.slice(start).flatMap(textLeaves);
  }

  async stop() {
    if (this.closed !== undefined) return;
    this.child.stdin.end();
    await new Promise((resolveStop) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGTERM");
        resolveStop();
      }, 1_000);
      this.child.once("close", () => {
        clearTimeout(timer);
        resolveStop();
      });
    });
  }
}

async function createFixture(root, runtime, state) {
  const spec = runtimeSpecs[runtime];
  const workspace = join(root, `${runtime}-${state}`);
  const home = join(workspace, "home");
  const agentDir = join(workspace, "agent");
  const projectDir = join(workspace, "project");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(agentDir, { recursive: true }), mkdir(projectDir, { recursive: true })]);

  const configPath = join(agentDir, spec.configName);
  const originalText = spec.configText("original");
  const changedText = spec.configText("changed");
  if (state === "valid") {
    await writeFile(configPath, originalText, "utf8");
  } else if (state === "ambiguous") {
    await Promise.all([
      writeFile(join(agentDir, "settings.json"), runtimeSpecs.pi.configText("ambiguous-pi"), "utf8"),
      writeFile(join(agentDir, "config.yml"), runtimeSpecs.omp.configText("ambiguous-omp"), "utf8"),
    ]);
  }

  return {
    agentDir,
    changedText,
    configPath,
    environment: isolatedEnvironment(home, agentDir),
    originalText,
    projectDir,
    spec,
  };
}

async function installPackage(runtime, fixture) {
  const installArgs = fixture.spec.installArgs(packageRoot);
  assert.equal(
    installArgs.includes("--extension"),
    false,
    `${runtime} package installation must use manifest discovery rather than an explicit extension flag`,
  );
  const result = await runProcess(fixture.spec.executable, installArgs, {
    cwd: fixture.projectDir,
    env: fixture.environment,
    label: `${runtime} package install/link`,
  });
  if (result.missing) {
    console.log(`SKIP ${runtime}: ${fixture.spec.executable} is not installed`);
    return false;
  }
  return true;
}

async function startRuntime(runtime, fixture) {
  const args = fixture.spec.rpcArgs();
  assert.equal(
    args.includes("--extension"),
    false,
    `${runtime} smoke runtime must rely on installed-package discovery`,
  );
  return RpcRuntime.start(fixture.spec.executable, args, {
    cwd: fixture.projectDir,
    env: fixture.environment,
    label: `${runtime} isolated RPC runtime`,
  });
}

async function assertCommandDiscovery(runtime, rpc, spec) {
  const response = await rpc.request({
    id: "discovery",
    type: spec.discoveryCommand,
  });
  assert.equal(response.success, true, `${runtime} command discovery must succeed`);
  const commands = response.data?.commands;
  assert.ok(Array.isArray(commands), `${runtime} command discovery must return commands`);
  assert.equal(
    commands.some((command) => command && command.name === "model-config"),
    true,
    `${runtime} must discover the package default export's model-config command without --extension. stderr:\n${rpc.stderr}`,
  );
}

function profilePathFrom(messages) {
  const message = messages.find((entry) => entry.startsWith('Profile "baseline" path: '));
  assert.ok(message, "path command must reveal the saved snapshot path without printing its contents");
  const profilePath = message.slice('Profile "baseline" path: '.length);
  assert.equal(isAbsolute(profilePath), true, "saved profile path must be absolute");
  return profilePath;
}

function assertNoSyntheticSecret(messages, label) {
  assert.equal(
    messages.some((message) => message.includes(syntheticSecret) || message.includes(syntheticApiKey)),
    false,
    `${label} must not disclose synthetic configuration or authentication values`,
  );
}

async function runHappyPath(runtime, root) {
  const fixture = await createFixture(root, runtime, "valid");
  if (!(await installPackage(runtime, fixture))) return { skipped: true };
  const rpc = await startRuntime(runtime, fixture);
  try {
    await assertCommandDiscovery(runtime, rpc, fixture.spec);
    const pathMessages = await rpc.invokeSlash(
      "/model-config path",
      `Active configuration path: ${fixture.configPath}`,
    );
    assertNoSyntheticSecret(pathMessages, `${runtime} path`);

    const initialStatus = await rpc.invokeSlash("/model-config status", `Runtime: ${runtime}.`);
    assert.equal(
      initialStatus.some((message) => message.includes(`Active path: ${fixture.configPath}.`)),
      true,
      `${runtime} status must resolve the active path from getAgentDir() rather than the project cwd`,
    );
    assert.equal(
      initialStatus.some((message) => message.includes("Live model: openai/gpt-4o-mini.")),
      true,
      `${runtime} status must adapt the public current-model API`,
    );
    assertNoSyntheticSecret(initialStatus, `${runtime} status`);

    const saveMessages = await rpc.invokeSlash(
      "/model-config save baseline",
      'Saved profile "baseline".',
    );
    const profileMessages = await rpc.invokeSlash(
      "/model-config path baseline",
      'Profile "baseline" path: ',
    );
    const profilePath = profilePathFrom(profileMessages);
    assert.equal(relative(fixture.agentDir, profilePath).startsWith(".."), false);
    assert.equal((await stat(profilePath)).mode & 0o777, 0o600, "saved snapshots must remain private");
    assertNoSyntheticSecret([...saveMessages, ...profileMessages], `${runtime} save`);

    await writeFile(fixture.configPath, fixture.changedText, "utf8");
    const applyMessages = await rpc.invokeSlash(
      "/model-config baseline",
      'Applied profile "baseline".',
    );
    assert.equal(
      applyMessages.some((message) => message.includes("Restart Pi/OMP before relying on other changed settings.")),
      true,
      `${runtime} apply must distinguish live model selection from settings that require restart`,
    );
    assert.equal(await readFile(fixture.configPath, "utf8"), fixture.originalText);

    const appliedStatus = await rpc.invokeSlash(
      "/model-config status",
      'Active configuration matches profile "baseline".',
    );
    assert.equal(
      appliedStatus.some((message) => message.includes("Restart Pi/OMP before relying on other changed settings.")),
      true,
      `${runtime} status must preserve restart-required guidance after an apply`,
    );

    const restoreMessages = await rpc.invokeSlash(
      "/model-config restore",
      'Restored recovery "',
    );
    assert.equal(
      restoreMessages.some((message) => message.includes("Restart Pi/OMP before relying on other changed settings.")),
      true,
      `${runtime} restore must report restart-required settings truthfully`,
    );
    assert.equal(await readFile(fixture.configPath, "utf8"), fixture.changedText);
    assertNoSyntheticSecret(rpc.frames.flatMap(textLeaves), `${runtime} complete smoke transcript`);
    return { skipped: false };
  } finally {
    await rpc.stop();
  }
}

async function assertDeferredResolverFailure(runtime, root, state, expectedFailure) {
  const fixture = await createFixture(root, runtime, state);
  if (!(await installPackage(runtime, fixture))) return { skipped: true };
  const rpc = await startRuntime(runtime, fixture);
  try {
    await assertCommandDiscovery(runtime, rpc, fixture.spec);
    const messages = await rpc.invokeSlash("/model-config path", expectedFailure);
    assertNoSyntheticSecret(messages, `${runtime} ${state} resolver error`);
    return { skipped: false };
  } finally {
    await rpc.stop();
  }
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), "pi-config-profiles-package-loading-"));
  try {
    const pi = await runHappyPath("pi", root);
    const omp = await runHappyPath("omp", root);
    const missingPi = await assertDeferredResolverFailure(
      "pi",
      root,
      "missing",
      "No supported configuration",
    );
    const ambiguousOmp = await assertDeferredResolverFailure(
      "omp",
      root,
      "ambiguous",
      "Ambiguous runtime configuration",
    );

    assert.equal(pi.skipped || omp.skipped, false, "the local release gate requires both Pi and OMP CLIs");
    assert.equal(missingPi.skipped || ambiguousOmp.skipped, false, "resolver diagnostics require both local CLIs");
    console.log("Package loading smoke passed for isolated Pi and OMP runtimes.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await main();
