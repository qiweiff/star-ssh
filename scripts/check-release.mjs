import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const json = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const { version } = json("package.json");
const lock = json("package-lock.json");
const metadata = JSON.parse(execFileSync("cargo", [
  "metadata", "--locked", "--no-deps", "--format-version", "1",
  "--manifest-path", "src-tauri/Cargo.toml",
], { cwd: root, encoding: "utf8" }));

const versions = {
  "package-lock.json": lock.version,
  "package-lock.json (root)": lock.packages[""].version,
  "tauri.conf.json": json("src-tauri/tauri.conf.json").version,
  "Cargo.toml": metadata.packages.find((pkg) => pkg.name === "star-ssh")?.version,
};
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a numeric desktop version.");
for (const [file, actual] of Object.entries(versions)) {
  if (actual !== version) throw new Error(`${file} has version ${actual}, expected ${version}.`);
}

// Preview tags share the numeric installer version. The tag names the release assets.
const tag = process.argv[2] ?? `v${version}`;
const match = /^v(\d+\.\d+\.\d+)(?:-(?:alpha|beta|rc)\.[1-9]\d*)?$/.exec(tag);
if (!match || match[1] !== version) {
  throw new Error(`Expected v${version} or a preview tag such as v${version}-beta.1.`);
}
console.log(tag);
