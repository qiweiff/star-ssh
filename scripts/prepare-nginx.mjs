import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const buildDir = join(import.meta.dirname, "nginx");
const resourceDir = join(root, "src-tauri", "resources");
const cacheDir = join(root, "tmp", "nginx");
const cachePath = join(cacheDir, "resources.json");
const targets = ["amd64", "arm64"];

const recipe = ["Dockerfile", "sources.txt"]
  .map((name) => sha256(join(buildDir, name)))
  .join(":");
const cache = readCache();

const cacheValid = cache?.recipe === recipe && targets.every((arch) => {
  const output = resourcePath(arch);
  return existsSync(output) && sha256(output) === cache.hashes?.[arch];
});

if (cacheValid) {
  console.log("Bundled nginx binaries are already available");
} else {
  buildNginx();
}

function resourcePath(arch) {
  return join(resourceDir, `nginx-linux-${arch}`);
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex").toUpperCase();
}

function readCache() {
  try {
    return JSON.parse(readFileSync(cachePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function buildNginx() {
  mkdirSync(resourceDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  const staging = mkdtempSync(join(cacheDir, "build-"));
  try {
    const platforms = targets.map((arch) => `linux/${arch}`).join(",");
    execFileSync(
      "docker",
      ["buildx", "build", "--platform", platforms,
        "--output", `type=local,dest=${staging}`, buildDir],
      { stdio: "inherit" },
    );

    const hashes = {};
    for (const arch of targets) {
      const binary = join(staging, `linux_${arch}`, "nginx");
      if (statSync(binary).size === 0) throw new Error(`The built nginx binary for ${arch} is empty.`);
      hashes[arch] = sha256(binary);
    }
    for (const arch of targets) {
      renameSync(join(staging, `linux_${arch}`, "nginx"), resourcePath(arch));
    }
    const stagedCache = join(staging, "resources.json");
    writeFileSync(stagedCache, JSON.stringify({ recipe, hashes }, null, 2) + "\n");
    renameSync(stagedCache, cachePath);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
