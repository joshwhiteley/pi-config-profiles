import { createHash } from "node:crypto";

import { parseDocument } from "yaml";

import type { ResolvedRuntime } from "./runtime-resolver.js";
import type { ConfigSnapshot, LiveTarget } from "./types.js";

export type ParsedConfig = Record<string, unknown>;

export interface ConfigAdapter {
  parse(text: string): ParsedConfig;
  deriveLiveTarget(parsed: ParsedConfig, captured?: LiveTarget): LiveTarget;
}

const recognizedThinkingLevels = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

function isPlainObject(value: unknown): value is ParsedConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function locationFromOffset(text: string, offset: number): string {
  const position = Math.min(offset, text.length);
  let line = 1;
  let column = 1;
  for (let index = 0; index < position; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x0d) {
      line += 1;
      column = 1;
      if (index + 1 < position && text.charCodeAt(index + 1) === 0x0a) {
        index += 1;
      }
    } else if (code === 0x0a) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return `line ${line}, column ${column}`;
}

function jsonSyntaxErrorOffset(text: string): number | undefined {
  let index = 0;

  function skipWhitespace(): void {
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
        break;
      }
      index += 1;
    }
  }

  function parseString(): boolean {
    if (text.charCodeAt(index) !== 0x22) {
      return false;
    }
    index += 1;

    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === 0x22) {
        index += 1;
        return true;
      }
      if (code <= 0x1f) {
        return false;
      }
      if (code !== 0x5c) {
        index += 1;
        continue;
      }

      index += 1;
      const escape = text.charCodeAt(index);
      if (
        escape === 0x22 ||
        escape === 0x2f ||
        escape === 0x5c ||
        escape === 0x62 ||
        escape === 0x66 ||
        escape === 0x6e ||
        escape === 0x72 ||
        escape === 0x74
      ) {
        index += 1;
        continue;
      }
      if (escape !== 0x75) {
        return false;
      }

      index += 1;
      for (let digit = 0; digit < 4; digit += 1) {
        const hex = text.charCodeAt(index);
        const isHex =
          (hex >= 0x30 && hex <= 0x39) ||
          (hex >= 0x41 && hex <= 0x46) ||
          (hex >= 0x61 && hex <= 0x66);
        if (!isHex) {
          return false;
        }
        index += 1;
      }
    }
    return false;
  }

  function parseLiteral(literal: string): boolean {
    for (let offset = 0; offset < literal.length; offset += 1) {
      if (text.charCodeAt(index) !== literal.charCodeAt(offset)) {
        return false;
      }
      index += 1;
    }
    return true;
  }

  function parseNumber(): boolean {
    if (text.charCodeAt(index) === 0x2d) {
      index += 1;
    }

    let code = text.charCodeAt(index);
    if (code === 0x30) {
      index += 1;
      code = text.charCodeAt(index);
      if (code >= 0x30 && code <= 0x39) {
        return false;
      }
    } else if (code >= 0x31 && code <= 0x39) {
      do {
        index += 1;
        code = text.charCodeAt(index);
      } while (code >= 0x30 && code <= 0x39);
    } else {
      return false;
    }

    if (text.charCodeAt(index) === 0x2e) {
      index += 1;
      code = text.charCodeAt(index);
      if (code < 0x30 || code > 0x39) {
        return false;
      }
      do {
        index += 1;
        code = text.charCodeAt(index);
      } while (code >= 0x30 && code <= 0x39);
    }

    code = text.charCodeAt(index);
    if (code === 0x65 || code === 0x45) {
      index += 1;
      code = text.charCodeAt(index);
      if (code === 0x2b || code === 0x2d) {
        index += 1;
        code = text.charCodeAt(index);
      }
      if (code < 0x30 || code > 0x39) {
        return false;
      }
      do {
        index += 1;
        code = text.charCodeAt(index);
      } while (code >= 0x30 && code <= 0x39);
    }
    return true;
  }

  function parseArray(): boolean {
    index += 1;
    skipWhitespace();
    if (text.charCodeAt(index) === 0x5d) {
      index += 1;
      return true;
    }

    while (index < text.length) {
      if (!parseValue()) {
        return false;
      }
      skipWhitespace();
      const code = text.charCodeAt(index);
      if (code === 0x5d) {
        index += 1;
        return true;
      }
      if (code !== 0x2c) {
        return false;
      }
      index += 1;
      skipWhitespace();
    }
    return false;
  }

  function parseObject(): boolean {
    index += 1;
    skipWhitespace();
    if (text.charCodeAt(index) === 0x7d) {
      index += 1;
      return true;
    }

    while (index < text.length) {
      if (!parseString()) {
        return false;
      }
      skipWhitespace();
      if (text.charCodeAt(index) !== 0x3a) {
        return false;
      }
      index += 1;
      skipWhitespace();
      if (!parseValue()) {
        return false;
      }
      skipWhitespace();
      const code = text.charCodeAt(index);
      if (code === 0x7d) {
        index += 1;
        return true;
      }
      if (code !== 0x2c) {
        return false;
      }
      index += 1;
      skipWhitespace();
    }
    return false;
  }

  function parseValue(): boolean {
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      return parseString();
    }
    if (code === 0x7b) {
      return parseObject();
    }
    if (code === 0x5b) {
      return parseArray();
    }
    if (code === 0x74) {
      return parseLiteral("true");
    }
    if (code === 0x66) {
      return parseLiteral("false");
    }
    if (code === 0x6e) {
      return parseLiteral("null");
    }
    if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
      return parseNumber();
    }
    return false;
  }

  skipWhitespace();
  if (!parseValue()) {
    return index;
  }
  skipWhitespace();
  return index === text.length ? undefined : index;
}

function parseJsonObject(text: string): ParsedConfig {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    let offset: number | undefined;
    try {
      offset = jsonSyntaxErrorOffset(text);
    } catch {
      throw new Error("Invalid JSON configuration.");
    }
    const location = offset === undefined ? undefined : locationFromOffset(text, offset);
    throw new Error(`Invalid JSON configuration${location === undefined ? "" : ` at ${location}`}.`);
  }

  if (!isPlainObject(value)) {
    throw new Error("Invalid JSON configuration: root must be an object.");
  }
  return value;
}

function yamlErrorLocation(error: unknown, text: string): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  if ("linePos" in error) {
    const linePos = error.linePos;
    if (
      Array.isArray(linePos) &&
      typeof linePos[0] === "object" &&
      linePos[0] !== null
    ) {
      const { line, col } = linePos[0];
      if (typeof line === "number" && typeof col === "number") {
        return `line ${line}, column ${col}`;
      }
    }
  }

  if ("pos" in error && Array.isArray(error.pos) && typeof error.pos[0] === "number") {
    return locationFromOffset(text, error.pos[0]);
  }
  return undefined;
}

function parseYamlObject(text: string): ParsedConfig {
  let document;
  try {
    document = parseDocument(text, { prettyErrors: false });
  } catch {
    throw new Error("Invalid YAML configuration.");
  }

  const firstError = document.errors[0];
  if (firstError !== undefined) {
    const location = yamlErrorLocation(firstError, text);
    throw new Error(`Invalid YAML configuration${location === undefined ? "" : ` at ${location}`}.`);
  }

  let value: unknown;
  try {
    value = document.toJS() as unknown;
  } catch {
    throw new Error("Invalid YAML configuration.");
  }

  if (!isPlainObject(value)) {
    throw new Error("Invalid YAML configuration: root must be an object.");
  }
  return value;
}

function optionalNonblankString(
  object: ParsedConfig,
  key: string,
  description: string,
): string | undefined {
  const value = object[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid ${description}: expected a nonblank string.`);
  }
  return value;
}

function capturedTargetOrThrow(captured: LiveTarget | undefined): LiveTarget {
  if (
    captured === undefined ||
    typeof captured.provider !== "string" ||
    captured.provider.trim().length === 0 ||
    typeof captured.modelId !== "string" ||
    captured.modelId.trim().length === 0
  ) {
    throw new Error("Configuration does not provide a usable provider and model target.");
  }
  return captured;
}

function configuredThinkingLevel(parsed: ParsedConfig): string | undefined {
  return optionalNonblankString(parsed, "defaultThinkingLevel", "thinking level");
}

export const PI_ADAPTER: ConfigAdapter = {
  parse: parseJsonObject,

  deriveLiveTarget(parsed, captured) {
    const provider = optionalNonblankString(parsed, "defaultProvider", "provider");
    const modelId = optionalNonblankString(parsed, "defaultModel", "model");
    if (provider === undefined || modelId === undefined) {
      return capturedTargetOrThrow(captured);
    }

    const thinkingLevel = configuredThinkingLevel(parsed);
    return {
      provider,
      modelId,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    };
  },
};

export const OMP_ADAPTER: ConfigAdapter = {
  parse: parseYamlObject,

  deriveLiveTarget(parsed, captured) {
    const modelRoles = parsed.modelRoles;
    if (modelRoles === undefined) {
      return capturedTargetOrThrow(captured);
    }
    if (!isPlainObject(modelRoles)) {
      throw new Error("Invalid OMP model target: modelRoles must be an object.");
    }

    const configuredTarget = optionalNonblankString(modelRoles, "default", "OMP default model target");
    if (configuredTarget === undefined) {
      return capturedTargetOrThrow(captured);
    }

    const separator = configuredTarget.indexOf("/");
    if (separator < 0) {
      throw new Error("Invalid OMP model target: expected provider/model.");
    }

    const provider = configuredTarget.slice(0, separator);
    let modelId = configuredTarget.slice(separator + 1);
    if (provider.trim().length === 0) {
      throw new Error("Invalid OMP provider: expected a nonblank string.");
    }

    let thinkingLevel = configuredThinkingLevel(parsed);
    const finalColon = modelId.lastIndexOf(":");
    if (finalColon >= 0) {
      const suffix = modelId.slice(finalColon + 1);
      if (recognizedThinkingLevels.has(suffix)) {
        modelId = modelId.slice(0, finalColon);
        thinkingLevel = suffix;
      }
    }
    if (modelId.trim().length === 0) {
      throw new Error("Invalid OMP model: expected a nonblank string.");
    }

    return {
      provider,
      modelId,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    };
  },
};

export function createSnapshot(
  resolved: ResolvedRuntime,
  text: string,
  captured?: LiveTarget,
): ConfigSnapshot {
  const parsed = resolved.adapter.parse(text);
  const liveTarget = resolved.adapter.deriveLiveTarget(parsed, captured);
  return {
    runtime: resolved.kind,
    fileName: resolved.fileName,
    text,
    sha256: createHash("sha256").update(text).digest("hex"),
    liveTarget,
  };
}
