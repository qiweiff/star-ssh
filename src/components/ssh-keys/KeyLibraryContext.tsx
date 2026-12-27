import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData, type PanelDataStatus } from "../../hooks/usePanelData";
import type { TerminalTab } from "../../types";
import { keyTargets, type KeyLibrary, type KeyTarget, type LocalKey } from "./keys";

type KeyRequest = { sessionId: string; key: LocalKey };

type LibraryContext = {
  local: PanelDataStatus<KeyLibrary>;
  getTargets: () => KeyTarget[];
  openLibrary: () => void;
  selectTarget: (target: KeyTarget, key: LocalKey) => void;
  request?: KeyRequest;
  handled: (request: KeyRequest) => void;
};

const Context = createContext<LibraryContext | null>(null);
const loadLibrary = () => invoke<KeyLibrary>("ssh_management_local_keys");

export function KeyLibraryProvider({ tabs, openLibrary, openServer, children }: {
  tabs: TerminalTab[];
  openLibrary: () => void;
  openServer: (tabId: string) => void;
  children: ReactNode;
}) {
  const local = usePanelData("ssh-key-library", loadLibrary, { auto: false });
  const [request, setRequest] = useState<KeyRequest>();
  const handled = useCallback((value: KeyRequest) => {
    setRequest((pending) => pending === value ? undefined : pending);
  }, []);

  function selectTarget(target: KeyTarget, key: LocalKey) {
    // Only navigate. The destination re-reads this account's files and
    // requires confirmation before sending the public key.
    setRequest({ sessionId: target.sessionId, key });
    openServer(target.tabId);
  }

  return (
    <Context.Provider value={{ local, getTargets: () => keyTargets(tabs), openLibrary, selectTarget, request, handled }}>
      {children}
    </Context.Provider>
  );
}

export function useKeyLibrary(active: boolean) {
  const library = useContext(Context);
  if (!library) throw new Error("Missing KeyLibraryProvider");
  const { refresh } = library.local;
  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);
  return library;
}
