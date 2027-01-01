import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const resourceDir = join(root, "src-tauri", "resources");
const staging = join(root, "tmp", "remote-helper");
const prebuilt = process.env.STAR_SSH_PREBUILT_HELPER === "1";
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const schema = readFileSync(join(root, "helper", "schema-version.txt"), "utf8").trim();
mkdirSync(resourceDir, { recursive: true });
if (!prebuilt) {
  const windows = process.platform === "win32";
  execFileSync(windows ? "wsl.exe" : "bash",
    windows ? ["--", "bash", "-lc", "bash helper/build-linux.sh"] : ["helper/build-linux.sh"],
    { cwd: root, stdio: "inherit" });
}

// CI packages the same tested ELF files on Windows and Ubuntu. Local builds
// never reuse the staging area without explicitly opting in.
const manifest = { version, schema, files: {} };
const binaries = [];
for (const [arch, machine] of [["amd64", 62], ["arm64", 183]]) {
  const name = "star-ssh-helper-linux-" + arch;
  const data = readFileSync(join(prebuilt ? staging : resourceDir, name));
  if (data.subarray(0, 6).toString("hex") !== "7f454c460201" || data.readUInt16LE(18) !== machine) {
    throw new Error("Unexpected helper format or architecture: " + name);
  }
  manifest.files[name] = createHash("sha256").update(data).digest("hex");
  binaries.push([name, data]);
}
if (prebuilt) {
  const expected = JSON.parse(readFileSync(join(staging, "manifest.json"), "utf8"));
  if (JSON.stringify(manifest) !== JSON.stringify(expected)) throw new Error("Helper artifact mismatch");
}
const destination = prebuilt ? resourceDir : staging;
mkdirSync(destination, { recursive: true });
for (const [name, data] of binaries) {
  writeFileSync(join(destination, name), data);
  chmodSync(join(destination, name), 0o755);
}
if (!prebuilt) writeFileSync(join(staging, "manifest.json"), JSON.stringify(manifest) + "\n");
