import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("signs both release files with a disposable key and rejects mismatched keys and previews", () => {
  const directory = mkdtempSync(join(tmpdir(), "star-ssh-updater-"));
  const key = join(directory, "test.key");
  const env = { ...process.env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" };
  delete env.TAURI_SIGNING_PRIVATE_KEY;
  delete env.TAURI_SIGNING_PRIVATE_KEY_PATH;
  const run = (...args) => execFileSync(process.execPath, args, { env, stdio: "pipe" });
  const sign = (tag) => run("scripts/sign-update.mjs", directory, tag);
  const files = { "windows-x86_64": "x64-setup.exe", "linux-x86_64": "amd64.deb" };
  try {
    run("node_modules/@tauri-apps/cli/tauri.js", "signer", "generate", "--ci", "-w", key);
    env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(key, "utf8").trim();
    env.STAR_SSH_UPDATER_PUBKEY = readFileSync(key + ".pub", "utf8").trim();
    for (const suffix of Object.values(files)) {
      writeFileSync(join(directory, `star-ssh_1.2.3_${suffix}`), "test package " + suffix);
    }
    sign("v1.2.3");
    const manifest = JSON.parse(readFileSync(join(directory, "latest.json"), "utf8"));
    expect(manifest.version).toBe("1.2.3");
    for (const [platform, suffix] of Object.entries(files)) {
      const name = `star-ssh_1.2.3_${suffix}`;
      const signature = readFileSync(join(directory, name + ".sig"), "utf8").trim();
      expect(manifest.platforms[platform]).toEqual({
        url: `https://github.com/qiweiff/star-ssh/releases/download/v1.2.3/${name}`, signature,
      });
      expect(Buffer.from(signature, "base64").toString("utf8")).toContain("\tversion:1.2.3");
    }
    expect(() => sign("v1.2.3-beta.1")).toThrow(/stable version tag/);
    env.STAR_SSH_UPDATER_PUBKEY = Buffer.from("comment\n" + Buffer.alloc(42).toString("base64")).toString("base64");
    expect(() => sign("v1.2.3")).toThrow(/Signing key or version mismatch/);
  } finally {
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  }
}, 30_000);
