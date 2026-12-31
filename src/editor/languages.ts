const extensionLanguages: Record<string, string> = {
  automount: "systemd",
  bash: "shellscript",
  c: "c",
  cc: "cpp",
  cfg: "ini",
  cjs: "javascript",
  cnf: "ini",
  conf: "ini",
  cpp: "cpp",
  css: "css",
  cts: "typescript",
  cxx: "cpp",
  env: "dotenv",
  fish: "fish",
  go: "go",
  h: "c",
  hh: "cpp",
  hpp: "cpp",
  htm: "html",
  html: "html",
  hxx: "cpp",
  ini: "ini",
  java: "java",
  js: "javascript",
  json: "json",
  jsonc: "jsonc",
  jsx: "jsx",
  less: "less",
  log: "log",
  lua: "lua",
  markdown: "markdown",
  md: "markdown",
  mjs: "javascript",
  mount: "systemd",
  mts: "typescript",
  netdev: "systemd",
  network: "systemd",
  path: "systemd",
  php: "php",
  pl: "perl",
  pm: "perl",
  ps1: "powershell",
  py: "python",
  rb: "ruby",
  rs: "rust",
  scope: "systemd",
  scss: "scss",
  service: "systemd",
  slice: "systemd",
  sh: "shellscript",
  socket: "systemd",
  sql: "sql",
  svg: "xml",
  target: "systemd",
  timer: "systemd",
  toml: "toml",
  ts: "typescript",
  tsx: "tsx",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  zsh: "shellscript",
};

const filenameLanguages: Record<string, string> = {
  ".bash_login": "shellscript",
  ".bash_logout": "shellscript",
  ".bash_profile": "shellscript",
  ".bashrc": "shellscript",
  ".env": "dotenv",
  ".gitattributes": "ini",
  ".gitconfig": "ini",
  ".gitmodules": "ini",
  ".htaccess": "apache",
  ".profile": "shellscript",
  ".zlogin": "shellscript",
  ".zprofile": "shellscript",
  ".zshenv": "shellscript",
  ".zshrc": "shellscript",
  "authorized_keys": "plaintext",
  "apache2.conf": "apache",
  environment: "dotenv",
  dockerfile: "docker",
  hosts: "plaintext",
  "httpd.conf": "apache",
  makefile: "make",
  "nginx.conf": "nginx",
  profile: "shellscript",
  "ssh_config": "ssh-config",
  "sshd_config": "ssh-config",
};

const pathSuffixLanguages: Array<[string, string]> = [
  ["/etc/environment", "dotenv"],
  ["/etc/default/locale", "ini"],
  ["/etc/profile", "shellscript"],
  ["/etc/hosts", "plaintext"],
  ["/etc/ssh/sshd_config", "ssh-config"],
  ["/etc/ssh/ssh_config", "ssh-config"],
  ["/.config/fish/config.fish", "fish"],
];

export function languageForFile(nameOrPath: string, content?: string) {
  const normalizedPath = nameOrPath.replace(/\\/g, "/").toLowerCase();
  const basename = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
  const extension = basename.includes(".") ? basename.split(".").pop() ?? "" : "";
  const byName = Object.prototype.hasOwnProperty.call(filenameLanguages, basename) ? filenameLanguages[basename] : undefined;
  const byExtension = Object.prototype.hasOwnProperty.call(extensionLanguages, extension) ? extensionLanguages[extension] : undefined;

  return (
    byName ??
    // A script or README can live next to server configuration files.
    (extension !== "conf" ? byExtension : undefined) ??
    languageForPath(normalizedPath) ??
    byExtension ??
    languageForContent(content) ??
    "plaintext"
  );
}

function languageForPath(normalizedPath: string) {
  const exactMatch = pathSuffixLanguages.find(([suffix]) =>
    normalizedPath.endsWith(suffix),
  )?.[1];
  if (exactMatch) {
    return exactMatch;
  }
  if (normalizedPath.includes("/etc/nginx/")) {
    return "nginx";
  }
  if (
    normalizedPath.includes("/etc/apache2/") ||
    normalizedPath.includes("/etc/httpd/")
  ) {
    return "apache";
  }
  if (
    normalizedPath.endsWith("/.ssh/config") ||
    normalizedPath.includes("/etc/ssh/ssh_config.d/") ||
    normalizedPath.includes("/etc/ssh/sshd_config.d/")
  ) {
    return "ssh-config";
  }
  if (
    normalizedPath.includes("/etc/systemd/") ||
    normalizedPath.includes("/.config/systemd/")
  ) {
    return "systemd";
  }
  return undefined;
}

function languageForContent(content?: string) {
  const sample = content?.slice(0, 4096).trimStart();
  if (!sample) {
    return undefined;
  }

  const firstLine = sample.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("#!")) {
    if (/\b(?:ba|z|fi)?sh\b|\/env\s+sh\b/.test(firstLine)) {
      return "shellscript";
    }
    if (/\bpython[0-9.]*\b/.test(firstLine)) {
      return "python";
    }
    if (/\bnode\b/.test(firstLine)) {
      return "javascript";
    }
  }

  const firstChar = sample[0];
  if (firstChar === "{" || firstChar === "[") {
    return "json";
  }
  if (firstChar === "<") {
    return "xml";
  }
  if (/^---\s*$/m.test(sample) || /^[A-Za-z0-9_.-]+:\s+\S/m.test(sample)) {
    return "yaml";
  }
  if (/^\s*\[[A-Za-z0-9_. -]+]\s*$/m.test(sample)) {
    return "ini";
  }
  if (looksLikeEnvFile(sample)) {
    return "ini";
  }
  if (/\b(?:server|location|upstream|http)\s*\{/.test(sample)) {
    return "nginx";
  }

  return undefined;
}

function looksLikeEnvFile(sample: string) {
  const meaningfulLines = sample
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (!meaningfulLines.length) {
    return false;
  }
  const assignmentLines = meaningfulLines.filter((line) =>
    /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=/.test(line),
  );
  return assignmentLines.length >= Math.min(3, meaningfulLines.length);
}
