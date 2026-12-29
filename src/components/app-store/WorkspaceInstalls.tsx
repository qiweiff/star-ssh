import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { InstallStep } from "../InstallProgress";
import type { WorkspaceAppId } from "./store";

// Keep progress scoped to the current SSH tab when switching between a
// dedicated workspace and the store. The workspace owns the actual operation.
type Steps = Partial<Record<WorkspaceAppId, { step: InstallStep; installed: boolean }>>;
const Read = createContext<Steps>({});
const Update = createContext<((change: (old: Steps) => Steps) => void) | undefined>(undefined);

export function WorkspaceInstalls({ children }: { children: ReactNode }) {
  const [steps, setSteps] = useState<Steps>({});
  return <Update.Provider value={setSteps}><Read.Provider value={steps}>{children}</Read.Provider></Update.Provider>;
}

export function useWorkspaceInstall(id: WorkspaceAppId, step: InstallStep | undefined, installed: boolean) {
  const update = useContext(Update);
  useEffect(() => {
    update?.(old => {
      if (!step && !old[id]) return old;
      return { ...old, [id]: step && { step, installed } };
    });
  }, [id, step, installed, update]);
  useEffect(() => () => update?.(old => old[id] ? { ...old, [id]: undefined } : old), [id, update]);
}

export function useStoreProgress(id?: WorkspaceAppId) {
  const steps = useContext(Read);
  return id && steps[id];
}
