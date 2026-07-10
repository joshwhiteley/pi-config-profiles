import assert from "node:assert/strict";
import test from "node:test";

import { OMP_ADAPTER, PI_ADAPTER, createSnapshot } from "../src/adapters.js";

const SECRET_SENTINEL = "SECRET_SENTINEL_must_not_escape_parse_errors";

interface Parser {
  parse(text: string): unknown;
}

function assertRedactedError(
  operation: () => unknown,
  expectedDescription: RegExp,
): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, expectedDescription);
    assert.equal(
      error.message.includes(SECRET_SENTINEL),
      false,
      "configuration failures must never echo source text or secrets",
    );
    return true;
  });
}

function assertRootIsRejected(
  adapter: Parser,
  text: string,
  format: "JSON" | "YAML",
): void {
  assertRedactedError(() => adapter.parse(text), new RegExp(`${format}|object`, "i"));
}

test("parses Pi JSON and OMP YAML object roots without rewriting their values", () => {
  assert.deepEqual(
    PI_ADAPTER.parse(
      '{"defaultProvider":"openai-codex","defaultModel":"gpt-5.6-sol","defaultThinkingLevel":"xhigh"}',
    ),
    {
      defaultProvider: "openai-codex",
      defaultModel: "gpt-5.6-sol",
      defaultThinkingLevel: "xhigh",
    },
  );
  assert.deepEqual(
    OMP_ADAPTER.parse(
      "modelRoles:\n  default: openai-codex/gpt-5.6-sol:high\ndefaultThinkingLevel: ultra\n",
    ),
    {
      modelRoles: { default: "openai-codex/gpt-5.6-sol:high" },
      defaultThinkingLevel: "ultra",
    },
  );
});

for (const malformedCase of [
  {
    name: "malformed Pi JSON",
    adapter: PI_ADAPTER as Parser,
    text: `{"defaultProvider":"openai-codex","secret":"${SECRET_SENTINEL}"`,
    expectedDescription: /JSON/i,
  },
  {
    name: "malformed OMP YAML",
    adapter: OMP_ADAPTER as Parser,
    text: `modelRoles:\n  default: [${SECRET_SENTINEL}\n`,
    expectedDescription: /YAML/i,
  },
]) {
  test(`redacts ${malformedCase.name} failures`, () => {
    assertRedactedError(
      () => malformedCase.adapter.parse(malformedCase.text),
      malformedCase.expectedDescription,
    );
  });
}

test("reports the exact location of an unambiguous multiline Pi JSON syntax token without leaking source", () => {
  const malformedJson = [
    "{",
    '  "defaultProvider": "openrouter",',
    `  "secret": "${SECRET_SENTINEL}",`,
    '  "defaultModel":,',
    "}",
  ].join("\n");

  assert.throws(() => PI_ADAPTER.parse(malformedJson), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "Invalid JSON configuration at line 4, column 18.");
    assert.equal(
      error.message.includes(SECRET_SENTINEL),
      false,
      "JSON syntax errors must not echo source text or secrets",
    );
    return true;
  });
});
for (const newlineCase of [
  { name: "standalone CR", lineEnding: "\r" },
  { name: "CRLF", lineEnding: "\r\n" },
]) {
  test(`reports the exact location of malformed Pi JSON with ${newlineCase.name} line endings`, () => {
    const malformedJson = [
      "{",
      `  "secret": "${SECRET_SENTINEL}",`,
      '  "defaultModel":,',
      "}",
    ].join(newlineCase.lineEnding);

    assert.throws(() => PI_ADAPTER.parse(malformedJson), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Invalid JSON configuration at line 3, column 18.");
      assert.equal(
        error.message.includes(SECRET_SENTINEL),
        false,
        "JSON syntax errors must not echo source text or secrets",
      );
      return true;
    });
  });
}

test("treats unknown YAML tags as inert scalar data", () => {
  assert.deepEqual(OMP_ADAPTER.parse(`tagged: !secret ${SECRET_SENTINEL}\n`), {
    tagged: SECRET_SENTINEL,
  });
});

test("rejects excessive YAML aliases without exposing their payload", () => {
  const excessiveAliases = [
    `payload: &payload { secret: ${SECRET_SENTINEL} }`,
    "references:",
    ...Array.from({ length: 101 }, () => "  - *payload"),
    "",
  ].join("\n");

  assert.throws(() => OMP_ADAPTER.parse(excessiveAliases), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^Invalid YAML configuration(?: at line \d+, column \d+)?\.$/);
    assert.equal(
      error.message.includes(SECRET_SENTINEL),
      false,
      "YAML alias errors must not echo source text or secrets",
    );
    assert.equal(
      error.message.includes("payload: &payload"),
      false,
      "YAML alias errors must not echo source lines",
    );
    return true;
  });
});

for (const rootCase of [
  { name: "a JSON array root", adapter: PI_ADAPTER as Parser, text: "[]", format: "JSON" as const },
  { name: "a JSON scalar root", adapter: PI_ADAPTER as Parser, text: '"model"', format: "JSON" as const },
  { name: "a JSON null root", adapter: PI_ADAPTER as Parser, text: "null", format: "JSON" as const },
  { name: "a YAML array root", adapter: OMP_ADAPTER as Parser, text: "- model", format: "YAML" as const },
  { name: "a YAML scalar root", adapter: OMP_ADAPTER as Parser, text: "model", format: "YAML" as const },
  { name: "a YAML null root", adapter: OMP_ADAPTER as Parser, text: "null", format: "YAML" as const },
]) {
  test(`rejects ${rootCase.name}`, () => {
    assertRootIsRejected(rootCase.adapter, rootCase.text, rootCase.format);
  });
}

test("derives Pi's configured provider, model, and thinking level", () => {
  const target = PI_ADAPTER.deriveLiveTarget(
    PI_ADAPTER.parse(
      '{"defaultProvider":"openai-codex","defaultModel":"gpt-5.6-sol","defaultThinkingLevel":"xhigh"}',
    ),
  );

  assert.deepEqual(target, {
    provider: "openai-codex",
    modelId: "gpt-5.6-sol",
    thinkingLevel: "xhigh",
  });
});

for (const suffixCase of [
  {
    name: "high",
    defaultModel: "openai-codex/gpt-5.6-sol:high",
    expected: {
      provider: "openai-codex",
      modelId: "gpt-5.6-sol",
      thinkingLevel: "high",
    },
  },
  {
    name: "xhigh",
    defaultModel: "openai-codex/gpt-5.6-sol:xhigh",
    expected: {
      provider: "openai-codex",
      modelId: "gpt-5.6-sol",
      thinkingLevel: "xhigh",
    },
  },
  {
    name: "ultra",
    defaultModel: "openai-codex/gpt-5.6-sol:ultra",
    expected: {
      provider: "openai-codex",
      modelId: "gpt-5.6-sol",
      thinkingLevel: "ultra",
    },
  },
]) {
  test(`extracts the recognized OMP ${suffixCase.name} thinking suffix`, () => {
    const target = OMP_ADAPTER.deriveLiveTarget(
      OMP_ADAPTER.parse(`modelRoles:\n  default: ${suffixCase.defaultModel}\n`),
    );

    assert.deepEqual(target, suffixCase.expected);
  });
}

test("splits an OMP target at its first slash while preserving later model-ID slashes", () => {
  const target = OMP_ADAPTER.deriveLiveTarget(
    OMP_ADAPTER.parse("modelRoles:\n  default: openrouter/anthropic/claude:high\n"),
  );

  assert.deepEqual(target, {
    provider: "openrouter",
    modelId: "anthropic/claude",
    thinkingLevel: "high",
  });
});

test("keeps punctuation and an unknown OMP suffix in the model ID while using the configured fallback thinking level", () => {
  const target = OMP_ADAPTER.deriveLiveTarget(
    OMP_ADAPTER.parse(
      "modelRoles:\n  default: openai-codex/gpt-5.6-sol:experimental\ndefaultThinkingLevel: ultra\n",
    ),
  );

  assert.deepEqual(target, {
    provider: "openai-codex",
    modelId: "gpt-5.6-sol:experimental",
    thinkingLevel: "ultra",
  });
});

test("uses captured metadata only when Pi or OMP configuration cannot provide a complete target", () => {
  const captured = {
    provider: "anthropic",
    modelId: "claude-sonnet-4.5",
    thinkingLevel: "high",
  };

  assert.deepEqual(
    PI_ADAPTER.deriveLiveTarget(
      PI_ADAPTER.parse('{"defaultProvider":"openai-codex","defaultModel":"gpt-5.6-sol"}'),
      captured,
    ),
    { provider: "openai-codex", modelId: "gpt-5.6-sol" },
    "a complete Pi target must take precedence over captured metadata",
  );
  assert.deepEqual(
    PI_ADAPTER.deriveLiveTarget(PI_ADAPTER.parse("{}"), captured),
    captured,
    "Pi must fall back to captured metadata when its default fields are incomplete",
  );
  assert.deepEqual(
    OMP_ADAPTER.deriveLiveTarget(OMP_ADAPTER.parse("modelRoles: {}\n"), captured),
    captured,
    "OMP must fall back to captured metadata when no default model is configured",
  );
  assert.deepEqual(
    OMP_ADAPTER.deriveLiveTarget(
      OMP_ADAPTER.parse("modelRoles:\n  default: openai-codex/gpt-5.6-sol:ultra\n"),
      captured,
    ),
    {
      provider: "openai-codex",
      modelId: "gpt-5.6-sol",
      thinkingLevel: "ultra",
    },
    "a complete OMP target must take precedence over captured metadata",
  );
});

test("rejects empty provider or model fields and profiles with no usable live target", () => {
  assert.throws(
    () =>
      PI_ADAPTER.deriveLiveTarget(
        PI_ADAPTER.parse('{"defaultProvider":"","defaultModel":"gpt-5.6-sol"}'),
      ),
    /provider|target/i,
  );
  assert.throws(
    () => OMP_ADAPTER.deriveLiveTarget(OMP_ADAPTER.parse("modelRoles:\n  default: openai-codex/\n")),
    /model|target/i,
  );
  assertRedactedError(
    () => PI_ADAPTER.deriveLiveTarget(PI_ADAPTER.parse(`{"secret":"${SECRET_SENTINEL}"}`)),
    /target|provider|model/i,
  );
  assertRedactedError(
    () => OMP_ADAPTER.deriveLiveTarget(OMP_ADAPTER.parse(`secret: ${SECRET_SENTINEL}\n`)),
    /target|provider|model/i,
  );
});

test("creates an OMP snapshot with the exact file name, source text, SHA-256, and derived target", () => {
  const sourceText = [
    "modelRoles:",
    "  default: openai-codex/gpt-5.6-sol:high",
    "defaultThinkingLevel: ultra",
    "",
  ].join("\n");

  const snapshot = createSnapshot(
    {
      kind: "omp",
      agentDir: "/custom/agent-dir",
      configPath: "/custom/agent-dir/config.yaml",
      fileName: "config.yaml",
      adapter: OMP_ADAPTER,
    },
    sourceText,
  );

  assert.deepEqual(snapshot, {
    runtime: "omp",
    fileName: "config.yaml",
    text: sourceText,
    sha256: "b6f4584ac69bcb5f147dacc0b9441d72f48e6a815c4d02223d724005c88d4640",
    liveTarget: {
      provider: "openai-codex",
      modelId: "gpt-5.6-sol",
      thinkingLevel: "high",
    },
  });
});
