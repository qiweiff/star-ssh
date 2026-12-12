import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const resourceDir = join(root, "src-tauri", "resources");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

mkdirSync(resourceDir, { recursive: true });
for (const arch of ["amd64", "arm64"]) {
  const name = `star-ssh-helper-linux-${arch}`;
  console.log(`Building ${name}`);
  execFileSync(
    "go",
    [
      "build", "-trimpath", "-buildvcs=false",
      "-ldflags", `-s -w -X main.helperVersion=${version}`,
      "-o", join(resourceDir, name),
      ".",
    ],
    {
      cwd: join(root, "helper"),
      env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: arch },
      stdio: "inherit",
    },
  );
}
