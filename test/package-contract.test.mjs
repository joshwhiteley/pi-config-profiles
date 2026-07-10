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
