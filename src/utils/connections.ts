import { getLocale, mark, tr } from "../i18n";
import type { ConnectionForm, ConnectionGroup, ConnectionPayload, SavedConnection } from "../types";

export const defaultGroupLabel = () => tr("默认分组");

export function connectionGroupLabel(name: string) {
  if (!name) return defaultGroupLabel();
  // A user may already have groups called both "Default group" and
  // "Default group (custom)". Reserve the whole suffix chain for display.
  const builtIn = defaultGroupLabel();
  if (!name.startsWith(builtIn)) return name;
  const suffix = tr("{0}（自定义）", "");
  const rest = name.slice(builtIn.length);
  return suffix && !rest.split(suffix).join("") ? name + suffix : name;
}

// Rust uses this exact fallback when a default-group ID has no custom label.
export function aiConnectionLabel(item: { group?: string; label: string }) {
  return item.group === "" && item.label === mark("默认分组") ? defaultGroupLabel() : item.label;
}

export function connectionGroupOptions(groupNames: string[], selected: string[], search: string) {
  const query = search.trim();
  const onlyDefault = selected.length === 1 && selected[0] === "";
  const options = [...new Set(["", ...groupNames, ...selected])].map((value) => ({
    value, label: connectionGroupLabel(value), create: false, disabled: !value && onlyDefault,
  }));
  if (!query) return options;
  // The built-in group keeps its reserved search term. For custom groups,
  // an exact stored name takes precedence over a generated display alias.
  const exact = query === defaultGroupLabel() ? options[0] :
    options.find(({ value }) => value === query) ?? options.find(({ label }) => label === query);
  // Enter skips disabled options. Never select a similarly named group by accident.
  if (exact?.disabled) return [exact];
  const matches = options.filter((item) => item !== exact && item.label.toLowerCase().includes(query.toLowerCase()));
  return [exact ?? { value: query, label: query, create: true, disabled: false }, ...matches];
}

export function normalizeGroupNames(names: string[]): string[] {
  const groups = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  if (!groups.length || names.includes("")) groups.push("");
  return groups;
}

function groupPositions(connection: Partial<SavedConnection>) {
  const positions = [{ group: connection.group ?? "", order: connection.order ?? 0 }, ...(connection.extraGroups ?? [])];
  if (connection.group && connection.defaultGroupOrder != null) {
    positions.push({ group: "", order: connection.defaultGroupOrder });
  }
  return positions;
}

export function connectionGroupNames(connection: Partial<SavedConnection>): string[] {
  return groupPositions(connection).map(({ group }) => group);
}

export function sameGroupSelection(left: string[], right: string[]) {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

export function buildConnectionGroups(saved: SavedConnection[], order: string[]): ConnectionGroup[] {
  const byGroup = new Map<string, { connection: SavedConnection; order: number }[]>();
  for (const connection of saved) {
    for (const { group, order } of groupPositions(connection)) {
      const members = byGroup.get(group) ?? [];
      members.push({ connection, order });
      byGroup.set(group, members);
    }
  }
  const names = new Set(order.includes("") ? order : ["", ...order]);
  const implicit = [...byGroup.keys()].filter((name) => !names.has(name));
  for (const name of implicit.sort((a, b) => a.localeCompare(b))) names.add(name);
  return [...names].map((name) => {
    const members = byGroup.get(name) ?? [];
    members.sort((a, b) => a.order - b.order || a.connection.createdAt - b.connection.createdAt ||
      (a.connection.id < b.connection.id ? -1 : a.connection.id > b.connection.id ? 1 : 0));
    return { name, label: connectionGroupLabel(name), connections: members.map(({ connection }) => connection) };
  });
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
  groups: [""],
  notes: "",
};

export function toConnectionPayload(values: ConnectionForm, libraryKey?: string): ConnectionPayload {
  const privateKey = values.privateKeySource === "library" ? libraryKey
    : values.privateKeySource === "paste" ? values.pastedPrivateKey.trim()
    : values.privateKeyFile?.content;
  if (values.authType === "privateKey" && values.privateKeySource === "library" && !privateKey) {
    throw new Error(tr("无法读取所选密钥，请重新选择"));
  }

  return {
    name: values.name,
    host: values.host,
    port: values.port,
    username: values.sshUser,
    authType: values.authType,
    password: values.authType !== "privateKey" ? values.sshSecret ?? "" : "",
    totpSecret: values.authType === "keyboardInteractive" && values.sshTotpEnabled
      ? values.sshTotpSeed?.trim() || undefined
      : undefined,
    privateKey: values.authType === "privateKey" ? privateKey ?? "" : "",
    privateKeyPassphrase:
      values.authType === "privateKey" ? values.privateKeyPassphrase : undefined,
    autoLoadFileManager: values.autoLoadFileManager,
    installStarSshHelper: values.installStarSshHelper,
    enableX11Forwarding: values.enableX11Forwarding,
    x11Display: values.x11Display || "localhost:0",
  };
}

export function toConnectionForm(connection: ConnectionPayload & Partial<SavedConnection>): ConnectionForm {
  return {
    name: connection.name,
    host: connection.host,
    port: connection.port,
    sshUser: connection.username,
    authType: connection.authType,
    sshSecret: connection.password,
    sshTotpEnabled: Boolean(connection.totpSecret),
    sshTotpSeed: connection.totpSecret ?? "",
    privateKeySource: "file",
    libraryKeyId: undefined,
    privateKeyFile: connection.privateKey ? { content: connection.privateKey } : undefined,
    pastedPrivateKey: "",
    privateKeyPassphrase: connection.privateKeyPassphrase,
    autoLoadFileManager: connection.autoLoadFileManager,
    installStarSshHelper: connection.installStarSshHelper,
    enableX11Forwarding: connection.enableX11Forwarding,
    x11Display: connection.x11Display || "localhost:0",
    groups: connectionGroupNames(connection),
    notes: connection.notes || "",
  };
}

export function matchesSavedConnectionForm(values: ConnectionForm, saved: SavedConnection) {
  const { privateKeyFile, groups, ...fields } = toConnectionForm(saved);
  return sameGroupSelection(values.groups, groups) &&
    values.privateKeyFile?.content === privateKeyFile?.content &&
    values.privateKeyFile?.path === privateKeyFile?.path &&
    (Object.keys(fields) as (keyof typeof fields)[]).every((key) => values[key] === fields[key]);
}

export function formatTimestamp(timestamp: number) {
  return new Date(timestamp * 1000).toLocaleString(getLocale());
}

export function formatConnectionTarget(connection: SavedConnection) {
  const authLabel = {
    password: "password",
    keyboardInteractive: "keyboard-interactive",
    privateKey: "key",
  }[connection.authType];
  return `${connection.username}@${connection.host} -p ${connection.port} (${authLabel})`;
}
