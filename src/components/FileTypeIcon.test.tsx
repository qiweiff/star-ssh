import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { fileIconFor } from "../utils/fileIcon";
import { FileTypeIcon } from "./FileTypeIcon";

it.each([
  ["nginx.conf", "nginx"],
  ["fastcgi.conf", "config"],
  ["sshd_config", "config"],
  ["app.service", "config"],
  [".env", "env"],
  [".env.production", "env"],
  ["docker-compose.yml", "docker"],
  ["project\\docker-compose.yml", "docker"],
  ["project\\config\\.env.production", "env"],
  ["/etc/nginx/conf.d/site.conf", "config"],
  ["compose.prod.yaml", "docker"],
  ["Dockerfile.dev", "docker"],
  ["app.yaml", "config"],
  ["backup.TAR.GZ", "archive"],
  ["README.md", "doc"],
  ["reload.sh", "script"],
  [".bashrc", "script"],
  ["main.ts", "code"],
  ["db.sqlite3", "database"],
  ["cover.png", "image"],
  ["id_ed25519.pub", "key"],
  ["fastcgi_params", "text"],
  ["mime.types", "text"],
  ["constructor", "text"],
])("classifies %s as %s", (name, expected) => {
  expect(fileIconFor({ kind: "file", name })).toBe(expected);
});

it("prioritizes file kind and expansion over the name", () => {
  const folder = { kind: "directory", name: "nginx.conf" } as const;
  expect(fileIconFor(folder)).toBe("folder");
  expect(fileIconFor(folder, true)).toBe("open");
  expect(fileIconFor({ ...folder, kind: "symlink" })).toBe("link");
});

it("renders a themed icon on first paint and keeps the loading indicator for real file operations", () => {
  const file = { kind: "file", name: "nginx.conf" } as const;
  const icon = renderToStaticMarkup(<FileTypeIcon file={file} />);
  expect(icon).toContain('color="var(--app-file-nginx)"');
  expect(icon).toContain('aria-hidden="true"');
  expect(renderToStaticMarkup(<FileTypeIcon file={file} loading />)).not.toContain("file-type-icon");
});
