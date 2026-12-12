import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload } from "../../types";

export type ProgramDefinition = {
  name: string;
  command: string;
  workingDirectory: string;
  note: string;
};

export type ProgramEntry = ProgramDefinition & {
  id: string;
  state: "running" | "stopped" | "starting" | "stopping" | "failed" | "unknown";
  stateError?: string;
};

export type ProgramList = { manager: string; canManage: boolean; programs: ProgramEntry[] };
export type ProgramControl = "start" | "stop" | "restart" | "delete";
type Mutation =
  | { type: ProgramControl; id: string }
  | { type: "create" | "update"; id: string; program: ProgramDefinition };

export function listPrograms(connection: ConnectionPayload) {
  return invoke<ProgramList>("programs_action", { connection, action: { type: "list" } });
}

export function readProgramLog(connection: ConnectionPayload, id: string) {
  return invoke<{ text: string }>("programs_action", { connection, action: { type: "logs", id } });
}

export function changeProgram(connection: ConnectionPayload, action: Mutation) {
  return invoke("programs_action", { connection, action });
}
