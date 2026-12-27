import type { ConnectionPayload, TerminalTab } from "../../types";
import { workspaceReadiness } from "../../utils/workspaceReadiness";

export type LocalKey = { id: string; name: string; fingerprint: string; encrypted: boolean };
export type KeyLibrary = { keys: LocalKey[]; unreadable: number };
export type AuthorizedKey = {
  path: string;
  fingerprint: string;
  algorithm: string;
  comment: string;
  permissionIssue: { path: string; repairable: boolean } | null;
};
export type AuthorizedKeys = { usingDefaultPaths: boolean; installPath: string | null; keys: AuthorizedKey[] };
export type KeyTarget = { tabId: string; sessionId: string; title: string; connection: ConnectionPayload };
export type GrantStatus = "granted" | "missing" | "permissions" | "unknown";
export type GrantRow = { local?: LocalKey; fingerprint: string; matches: AuthorizedKey[]; status: GrantStatus };

export function keyTargets(tabs: TerminalTab[]): KeyTarget[] {
  const seen = new Set<string>();
  const targets: KeyTarget[] = [];
  for (const tab of tabs) {
    const { ssh } = workspaceReadiness(tab);
    if (ssh.status !== "ready") continue;
    const { username, host, port } = ssh.connection;
    const identity = JSON.stringify([username, host, port]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    targets.push({ tabId: tab.id, sessionId: ssh.sessionId, title: tab.title, connection: ssh.connection });
  }
  return targets;
}

export function shortFingerprint(value: string) {
  return value.length > 23 ? `${value.slice(0, 15)}…${value.slice(-5)}` : value;
}

export function grantStatus(matches: AuthorizedKey[], remote?: AuthorizedKeys): GrantStatus {
  if (!remote) return "unknown";
  if (!matches.length) return remote.installPath ? "missing" : "unknown";
  return matches.every((item) => item.permissionIssue) ? "permissions" : "granted";
}

// A fingerprint can occur in more than one AuthorizedKeysFile. Keep every
// path for explicit revocation, but present one status per key.
export function grantRows(local: LocalKey[], remote?: AuthorizedKeys): GrantRow[] {
  const groups = new Map<string, AuthorizedKey[]>();
  for (const key of remote?.keys ?? []) {
    const group = groups.get(key.fingerprint);
    if (group) group.push(key);
    else groups.set(key.fingerprint, [key]);
  }
  const rows: GrantRow[] = local.map((key) => {
    const matches = groups.get(key.fingerprint) ?? [];
    return { local: key, fingerprint: key.fingerprint, matches, status: grantStatus(matches, remote) };
  });
  for (const key of local) groups.delete(key.fingerprint);
  for (const [fingerprint, matches] of groups) {
    rows.push({ fingerprint, matches, status: grantStatus(matches, remote) });
  }
  return rows;
}
