import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const notices = new Map();
const packages = new Set();

function run(command, args, env = {}) {
  return execFileSync(command, args, {
    cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  }).trim();
}

// Group identical texts without dropping any component's attribution.
function collect(directory, label) {
  if (packages.has(label)) return;
  packages.add(label);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^(licen[sc]es?|copying|copyright|notice|third[-_ ]?party[-_ ]?notices?)([._-].*)?$/i.test(entry.name)) continue;
    const content = readFileSync(join(directory, entry.name), "utf8").replaceAll("\r\n", "\n").trim();
    if (!content) continue;
    if (!notices.has(content)) notices.set(content, new Set());
    notices.get(content).add(label);
  }
}

const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
for (const [path, pkg] of Object.entries(lock.packages)) {
  if (!path || pkg.dev || !existsSync(join(root, path))) continue;
  const name = path.split("node_modules/").pop();
  collect(join(root, path), `npm ${name}@${pkg.version} (${pkg.license ?? "see upstream"})`);
}

const target = process.env.TAURI_ENV_TARGET_TRIPLE || run("rustc", ["-vV"]).match(/^host: (.+)$/m)[1].trim();
const metadata = JSON.parse(run("cargo", [
  "metadata", "--format-version", "1", "--locked", "--filter-platform", target,
  "--manifest-path", "src-tauri/Cargo.toml",
]));
for (const pkg of metadata.packages) {
  if (pkg.source) collect(dirname(pkg.manifest_path), `Cargo ${pkg.name}@${pkg.version} (${pkg.license ?? "see upstream"})`);
}

collect(run("go", ["env", "GOROOT"]), run("go", ["version"]));
for (const GOARCH of ["amd64", "arm64"]) {
  const output = run("go", [
    "-C", "helper", "list", "-mod=readonly", "-deps", "-f",
    "{{with .Module}}{{if not .Main}}{{.Path}}@{{.Version}}\t{{.Dir}}{{end}}{{end}}", ".",
  ], { GOARCH, GOOS: "linux", CGO_ENABLED: "0" });
  for (const line of new Set(output.split(/\r?\n/).filter(Boolean))) {
    const [name, dir] = line.split("\t");
    collect(dir, `Go ${name}`);
  }
}

const sections = [...notices].map(([body, labels]) => [...labels].sort().join("\n") + "\n\n" + body);
const report = [
  "StarSSH dependencies (" + target + ")\nSee also LICENSE, THIRD_PARTY_NOTICES.md and licenses/upstream.txt.",
  [...packages].sort().join("\n"),
  ...sections.sort(),
];
writeFileSync(join(root, "licenses", "dependencies.txt"), report.join("\n\n" + "=".repeat(72) + "\n\n") + "\n");
console.log(`Collected ${notices.size} unique notice texts for ${packages.size} dependencies.`);
