import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";

const ActivityContext = createContext(true);
export function WorkspaceActivity({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const parentActive = useContext(ActivityContext);
  return (
    <ActivityContext.Provider value={parentActive && active}>
      {children}
    </ActivityContext.Provider>
  );
}
export function useWorkspaceActive() {
  return useContext(ActivityContext);
}

function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

export function useWorkspaceVisible() {
  const visible = useSyncExternalStore(subscribeVisibility, () => !document.hidden);
  return useWorkspaceActive() && visible;
}

export function isWorkspacePanelActive(options: {
  rootActive: boolean;
  side: "left" | "right";
  key: string;
  activeKey?: string;
  fullscreenSide?: "left" | "right";
  expandedKey?: string;
  expandedSide: "left" | "right";
}) {
  if (!options.rootActive || options.key !== options.activeKey) return false;
  if (options.fullscreenSide) return options.fullscreenSide === options.side;
  return (
    !options.expandedKey ||
    (options.expandedSide === options.side && options.expandedKey === options.key)
  );
}
