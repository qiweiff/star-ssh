import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const outputDir = join(root, "src-tauri", "target", "release", "bundle", "deb");
const options = { cwd: root, stdio: "inherit" };

let dockerOs;
try {
  dockerOs = execFileSync("docker", ["info", "--format", "{{.OSType}}"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
} catch {
  console.error("Start Docker Desktop with Linux containers before running this build.");
  process.exit(1);
}

if (dockerOs !== "linux") {
  console.error("Switch Docker Desktop to Linux containers before running this build.");
  process.exit(1);
}

execFileSync(process.execPath, [join(import.meta.dirname, "prepare-nginx.mjs")], options);
execFileSync(process.execPath, [join(import.meta.dirname, "build-helper.mjs")], options);

mkdirSync(outputDir, { recursive: true });
const staging = mkdtempSync(join(outputDir, ".ubuntu-build-"));
try {
  execFileSync(
    "docker",
    [
      "buildx", "build",
      "--platform", "linux/amd64",
      "--build-arg", "STAR_SSH_UPDATER_PUBKEY",
      "--file", "scripts/ubuntu/Dockerfile",
      "--output", `type=local,dest=${relative(root, staging)}`,
      ".",
    ],
    options,
  );

  const packages = readdirSync(staging, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith("_amd64.deb"),
  );
  if (packages.length !== 1) {
    throw new Error(`Expected one amd64 Debian package, found ${packages.length}.`);
  }

  const { name } = packages[0];
  const output = join(outputDir, name);
  renameSync(join(staging, name), output);
  console.log(`Ubuntu package: ${output}`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
