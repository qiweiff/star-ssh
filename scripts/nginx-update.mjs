import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sources = join(import.meta.dirname, "nginx", "sources.txt");
const versionPattern = /^[1-9]\d{0,5}\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
const hashPattern = /^[a-f0-9]{64}$/;
const archive = (version) => "/download/nginx-" + version + ".tar.gz";

// Source releases use developer keys, separate from the DEB/RPM repository keys.
// Check rotations against https://nginx.org/en/pgp_keys.html before changing these pins.
const signers = {
  arut: "43387825DDB1BB97EC36BA5D007C8D7C15D87369",
  pluknet: "D6786CE303D9A9022998DC6CC8464D549AF75C0A",
  sb: "7338973069ED3F443F4D37DFA64FD5B17ADB39A8",
  thresh: "13C82A63B603576156E30A4EA0EA981B66B0D967",
  sai: "AC50DD4E7CD5D51FD00D1F4C4DB15B66AA75322B",
};

export function mainlineVersion(html) {
  const section = html.match(/<h4>\s*Mainline version\s*<\/h4>([\s\S]*?)<\/table>/i)?.[1] ?? "";
  const matches = [...section.matchAll(/href=["']\/download\/nginx-([\d.]+)\.tar\.gz["']/g)];
  const version = matches[0]?.[1];
  if (matches.length !== 1 || !versionPattern.test(version) || !section.includes(archive(version) + ".asc")) {
    throw new Error("Cannot identify the signed Nginx mainline release");
  }
  return version;
}

export function pinnedVersion(text) {
  const [name, hash, url, ...extra] = text.split(/\r?\n/, 1)[0].split(" ");
  const version = url?.match(/\/nginx-([\d.]+)\.tar\.gz$/)?.[1];
  if (name !== "nginx" || !hashPattern.test(hash) || !versionPattern.test(version) ||
      url !== "https://nginx.org" + archive(version) || extra.length ||
      text.split(/\r?\n/).slice(1).some((line) => /^nginx\s/.test(line))) {
    throw new Error("Unexpected Nginx source manifest");
  }
  return version;
}

export function newer(next, current) {
  if (!versionPattern.test(next) || !versionPattern.test(current)) throw new Error("Invalid version");
  const parts = current.split(".").map(Number);
  for (const [i, part] of next.split(".").map(Number).entries()) {
    if (part !== parts[i]) return part > parts[i];
  }
  return false;
}

export function updatedSources(text, version, hash) {
  if (!newer(version, pinnedVersion(text)) || !hashPattern.test(hash)) {
    throw new Error("Expected a newer Nginx release and a SHA-256 digest");
  }
  return text.replace(/^[^\r\n]+/, "nginx " + hash + " https://nginx.org" + archive(version));
}

function download(path, limit) {
  return execFileSync("curl", [
    "-fsS", "--proto", "=https", "--retry", "3", "--connect-timeout", "15",
    "--max-time", "90", "--max-filesize", String(limit), "https://nginx.org" + path,
  ], { maxBuffer: limit });
}

export function verifyNotice(license, notices) {
  const normalize = text => text.replaceAll("\r\n", "\n").trim();
  const bundled = normalize(notices).match(/\nnginx\n=====\n([\s\S]*?)\nnjs\n===\n/)?.[1];
  if (!bundled || !normalize(license) || normalize(license) !== normalize(bundled)) {
    throw new Error("Review the upstream Nginx license and update licenses/upstream.txt before publishing");
  }
}

export function verifiedHash(version, fetchFile = download) {
  if (!versionPattern.test(version)) throw new Error("Invalid version");
  const dir = mkdtempSync(join(tmpdir(), "starssh-nginx-"));
  try {
    const data = fetchFile(archive(version), 16 * 1024 * 1024);
    writeFileSync(join(dir, "nginx.tar.gz"), data);
    writeFileSync(join(dir, "nginx.asc"), fetchFile(archive(version) + ".asc", 65536));
    const gpg = (args, input) => execFileSync("gpg", [
      "--no-options", "--batch", "--homedir", dir, "--no-auto-key-retrieve", ...args,
    ], { cwd: dir, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    for (const [name, fingerprint] of Object.entries(signers)) {
      gpg(["--import"], fetchFile("/keys/" + name + ".key", 1024 * 1024));
      let status;
      try {
        status = gpg(["--status-fd=1", "--verify", "nginx.asc", "nginx.tar.gz"]);
      } catch (error) {
        if (error.stdout?.includes("[GNUPG:] NO_PUBKEY ")) continue;
        throw new Error("Nginx source signature verification failed");
      }
      const valid = status.split("\n").find((line) => line.startsWith("[GNUPG:] VALIDSIG "));
      if (valid?.trim().split(" ").at(-1) !== fingerprint ||
          /\[GNUPG:\] (?:EXPKEYSIG|EXPSIG|REVKEYSIG|BADSIG|ERRSIG) /.test(status)) {
        throw new Error("Unexpected or invalid Nginx release signer");
      }
      // A notice change needs review outside the automatic single-line PR.
      const license = execFileSync("tar", ["-xOf", "nginx.tar.gz", "nginx-" + version + "/LICENSE"],
        { cwd: dir, encoding: "utf8", maxBuffer: 65536 });
      verifyNotice(license, readFileSync(join(import.meta.dirname, "../licenses/upstream.txt"), "utf8"));
      return createHash("sha256").update(data).digest("hex");
    }
    throw new Error("No pinned Nginx release signer matched");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = readFileSync(sources, "utf8");
  const [command, version, hash] = process.argv.slice(2);
  if (command === "check") {
    const current = pinnedVersion(text);
    const latest = mainlineVersion(download("/en/download.html", 1024 * 1024).toString("utf8"));
    console.log("current=" + current);
    if (newer(latest, current)) {
      console.log("sha256=" + verifiedHash(latest));
      console.log("version=" + latest);
    } else {
      console.error("Bundled Nginx is up to date.");
    }
  } else if (command === "apply") {
    writeFileSync(sources, updatedSources(text, version, hash));
  } else {
    throw new Error("Use check or apply <version> <sha256>");
  }
}
