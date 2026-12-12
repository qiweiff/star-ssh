import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const directory = process.argv[2];
const tag = process.argv[3];
if (!directory || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  throw new Error("Expected an installer directory and a stable version tag.");
}
const version = tag.slice(1);
const key = process.env.STAR_SSH_UPDATER_PUBKEY?.trim();
if (!key || !process.env.TAURI_SIGNING_PRIVATE_KEY) {
  throw new Error("Configure the updater public key and private signing key before releasing.");
}

const decode = (text) => Buffer.from(text, "base64").toString("utf8").trim().split(/\r?\n/);
const publicKey = Buffer.from(decode(key)[1] ?? "", "base64");
if (publicKey.length !== 42) throw new Error("Invalid Tauri public key.");

const platforms = {};
for (const [platform, suffix] of [["windows-x86_64", "x64-setup.exe"], ["linux-x86_64", "amd64.deb"]]) {
  const name = `star-ssh_${version}_${suffix}`;
  const file = join(directory, name);
  const size = statSync(file).size;
  if (!size || size > 512 * 1024 * 1024) throw new Error(`Unexpected size of ${name}.`);

  execFileSync(process.execPath, [
    join(root, "node_modules/@tauri-apps/cli/tauri.js"), "signer", "sign", "--app-version", version, file,
  ], { stdio: ["ignore", "ignore", "inherit"] });
  const signature = readFileSync(`${file}.sig`, "utf8").trim();
  // Fail before publishing if the signing key ID differs from the one embedded in the apps.
  const [, encoded, comment] = decode(signature);
  const signed = Buffer.from(encoded, "base64");
  if (signed.length !== 74 || !signed.subarray(2, 10).equals(publicKey.subarray(2, 10))
      || !comment?.split("\t").includes(`version:${version}`)) {
    throw new Error(`Signing key or version mismatch for ${name}.`);
  }
  platforms[platform] = {
    url: `https://github.com/qiweiff/star-ssh/releases/download/${tag}/${name}`,
    signature,
  };
}
writeFileSync(join(directory, "latest.json"), JSON.stringify({ version, platforms }, null, 2) + "\n");
