import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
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

// The recipe includes all pinned modules and the base image, not just nginx's version.
const version = readFileSync(join(buildDir, "sources.txt"), "utf8")
  .split("\n", 1)[0].trim().match(/\/nginx-(\d+\.\d+\.\d+)\.tar\.gz$/)?.[1];
if (!version) throw new Error("Missing pinned nginx version");
const tag = "nginx-v" + version + "-" + createHash("sha256").update(recipe).digest("hex").slice(0, 12);
const releaseDir = join(root, "tmp", "nginx-release");
const asset = (arch) => tag + "-linux-" + arch;

if (process.argv[2] === "--tag") {
  console.log(tag);
} else if (process.argv[2] === "--stage") {
  if (!cacheValid) throw new Error("Build the pinned nginx binaries before signing");
  mkdirSync(releaseDir, { recursive: true });
  for (const arch of targets) copyFileSync(resourcePath(arch), join(releaseDir, asset(arch)));
} else if (process.argv[2] === "--restore") {
  restoreRelease();
} else if (cacheValid) {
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

// Called only on Linux with assets for this exact recipe. Verify both before using either.
function restoreRelease() {
  const files = targets.map((arch) => join(releaseDir, asset(arch)));
  execFileSync("bash", [join(import.meta.dirname, "verify-update-signatures.sh"), "0.0.0", ...files], { stdio: "inherit" });
  const hashes = {};
  for (const arch of targets) {
    const name = asset(arch);
    const binary = join(releaseDir, name);
    const comment = Buffer.from(readFileSync(binary + ".sig", "utf8"), "base64").toString("utf8").split(/\r?\n/)[2];
    const elf = readFileSync(binary);
    if (!comment?.split("\t").includes("file:" + name) || elf.length < 20 ||
        elf.readUInt32BE(0) !== 0x7f454c46 || elf.readUInt16LE(18) !== (arch === "amd64" ? 62 : 183)) {
      throw new Error("Unexpected signed nginx asset: " + name);
    }
    hashes[arch] = sha256(binary);
  }
  mkdirSync(resourceDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  for (const arch of targets) copyFileSync(join(releaseDir, asset(arch)), resourcePath(arch));
  writeFileSync(cachePath, JSON.stringify({ recipe, hashes }, null, 2) + "\n");
}
