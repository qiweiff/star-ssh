import { languageForFile } from "../editor/languages";
import type { RemoteFileEntry } from "../types";

export function fileIconFor(file: Pick<RemoteFileEntry, "kind" | "name">, open = false) {
  if (file.kind === "directory") return open ? "open" : "folder";
  if (file.kind === "symlink") return "link";
  if (file.kind !== "file") return "text";

  // Clipboard downloads can include the directory path in the task name.
  const separator = Math.max(file.name.lastIndexOf("/"), file.name.lastIndexOf("\\"));
  const name = file.name.slice(separator + 1).toLowerCase();
  if (/\.(?:zip|7z|rar|tar|gz|tgz|bz2|tbz2?|xz|txz|zst|lz4|jar|war|rpm|deb)$/.test(name)) return "archive";
  if (/\.(?:png|jpe?g|gif|svg|webp|avif|ico|bmp|tiff?)$/.test(name)) return "image";
  if (/^(?:authorized_keys|known_hosts|id_(?:rsa|ed25519|ecdsa))$|\.(?:pem|key|pub|crt|cer|p12|pfx)$/.test(name)) return "key";
  if (/^(?:dockerfile(?:\..+)?|(?:docker-)?compose(?:\..+)?\.ya?ml|\.dockerignore)$/.test(name)) return "docker";
  if (name.startsWith(".env.")) return "env";
  if (name === "nginx.conf.default") return "nginx";
  if (/^(?:readme|license|changelog|contributing)$|\.(?:mdx|rst|pdf)$/.test(name)) return "doc";
  if (/\.(?:bat|cmd|ksh)$/.test(name)) return "script";
  if (/\.(?:db|sqlite3?)$/.test(name)) return "database";

  switch (languageForFile(name)) {
    case "docker": return "docker";
    case "nginx": return "nginx";
    case "dotenv": return "env";
    case "markdown": return "doc";
    case "sql": return "database";
    case "shellscript":
    case "fish":
    case "powershell":
      return "script";
    case "apache":
    case "ini":
    case "json":
    case "jsonc":
    case "ssh-config":
    case "systemd":
    case "toml":
    case "xml":
    case "yaml":
      return "config";
    case "plaintext":
    case "log":
      return "text";
    default:
      return "code";
  }
}
