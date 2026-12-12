import type { ConnectionForm, ConnectionGroup, ConnectionPayload, SaveConnectionRequest, SavedConnection } from "../types";

export function buildConnectionGroups(saved: SavedConnection[], order: string[]): ConnectionGroup[] {
  const byGroup = new Map<string, SavedConnection[]>();
  for (const connection of saved) {
    const name = connection.group || "";
    const members = byGroup.get(name);
    if (members) members.push(connection);
    else byGroup.set(name, [connection]);
  }
  if (!saved.length && !order.some(Boolean)) return [];

  // Older catalogs contain only named groups and display the ungrouped section first.
  const names = new Set(order.includes("") ? order : ["", ...order]);
  const implicit = [...byGroup.keys()].filter((name) => !names.has(name));
  for (const name of implicit.sort((a, b) => a.localeCompare(b))) names.add(name);
  return [...names].map((name) => ({ name, label: name || "未分组", connections: byGroup.get(name) ?? [] }));
}

export const initialConnectionFormValues: ConnectionForm = {
  name: "",
  host: "",
  port: 22,
  sshUser: "",
  authType: "password",
  sshSecret: "",
  sshTotpEnabled: false,
  sshTotpSeed: "",
  privateKeySource: "file",
  pastedPrivateKey: "",
  privateKeyPassphrase: "",
  autoLoadFileManager: true,
  installStarSshHelper: false,
  enableX11Forwarding: false,
  x11Display: "localhost:0",
  group: "",
  notes: "",
};

export function toConnectionPayload(values: ConnectionForm): ConnectionPayload {
  const privateKey = values.privateKeySource === "paste"
    ? values.pastedPrivateKey.trim()
    : values.privateKeyFile?.content ?? "";

  return {
    name: values.name,
    host: values.host,
    port: values.port,
    username: values.sshUser,
    authType: values.authType,
    password: values.authType !== "privateKey" ? values.sshSecret : "",
    totpSecret: values.authType === "keyboardInteractive" && values.sshTotpEnabled
      ? values.sshTotpSeed?.trim() || undefined
      : undefined,
    privateKey: values.authType === "privateKey" ? privateKey : "",
    privateKeyPassphrase:
      values.authType === "privateKey" ? values.privateKeyPassphrase : undefined,
    autoLoadFileManager: values.autoLoadFileManager,
    installStarSshHelper: values.installStarSshHelper,
    enableX11Forwarding: values.enableX11Forwarding,
    x11Display: values.x11Display || "localhost:0",
  };
}

export function toConnectionForm(connection: SaveConnectionRequest): ConnectionForm {
  return {
    name: connection.name,
    host: connection.host,
    port: connection.port,
    sshUser: connection.username,
    authType: connection.authType || "password",
    sshSecret: connection.password,
    sshTotpEnabled: Boolean(connection.totpSecret),
    sshTotpSeed: connection.totpSecret ?? "",
    privateKeySource: "file",
    privateKeyFile: connection.privateKey ? { content: connection.privateKey } : undefined,
    pastedPrivateKey: "",
    privateKeyPassphrase: connection.privateKeyPassphrase,
    autoLoadFileManager: connection.autoLoadFileManager ?? false,
    installStarSshHelper: connection.installStarSshHelper ?? false,
    enableX11Forwarding: connection.enableX11Forwarding ?? false,
    x11Display: connection.x11Display || "localhost:0",
    group: connection.group || "",
    notes: connection.notes || "",
  };
}

export function matchesSavedConnectionForm(values: ConnectionForm, saved: SavedConnection) {
  const { privateKeyFile, ...fields } = toConnectionForm(saved);
  return values.privateKeyFile?.content === privateKeyFile?.content &&
    values.privateKeyFile?.path === privateKeyFile?.path &&
    (Object.keys(fields) as (keyof typeof fields)[]).every((key) => values[key] === fields[key]);
}

export function formatTimestamp(timestamp: number) {
  return new Date(timestamp * 1000).toLocaleString();
}

export function formatConnectionTarget(connection: SavedConnection) {
  const authLabel = {
    password: "password",
    keyboardInteractive: "keyboard-interactive",
    privateKey: "key",
  }[connection.authType || "password"];
  return `${connection.username}@${connection.host} -p ${connection.port} (${authLabel})`;
}
