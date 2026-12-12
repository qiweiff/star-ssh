import { useCallback, useEffect, useState } from "react";
import { readStoredValue, writeStoredValue } from "../utils/appStorage";
import { defaultLayout, type WorkspaceLayout } from "../workspace/layout";
import { decodeLayout, encodeLayout } from "../workspace/layoutStorage";

export type UpdateLayout = (tabId: string, update: (current: WorkspaceLayout) => WorkspaceLayout) => void;

export function useWorkspaceLayout(restoreOnStartup: boolean) {
  const [layouts, setLayouts] = useState(() =>
    restoreOnStartup ? decodeLayout(readStoredValue("workspace:layout", {})) : {},
  );
  const [filePanelWidth, setFilePanelWidth] = useState(() => {
    const width = readStoredValue("workspace:file-panel-width", 320);
    return Number.isFinite(width) && width > 0 ? width : 320;
  });
  const updateLayout: UpdateLayout = useCallback((tabId, update) => {
    setLayouts((current) => {
      const previous = current[tabId] ?? defaultLayout;
      const next = update(previous);
      return previous === next ? current : { ...current, [tabId]: next };
    });
  }, []);
  const removeLayouts = useCallback((tabIds: string[]) => {
    setLayouts((current) => {
      const next = { ...current };
      for (const id of tabIds) delete next[id];
      return next;
    });
  }, []);
  const persistWorkspaceLayout = useCallback(() => {
    writeStoredValue("workspace:layout", encodeLayout(layouts));
  }, [layouts]);
  useEffect(() => {
    const timer = window.setTimeout(persistWorkspaceLayout, 200);
    window.addEventListener("pagehide", persistWorkspaceLayout);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", persistWorkspaceLayout);
    };
  }, [persistWorkspaceLayout]);
  useEffect(() => {
    writeStoredValue("workspace:file-panel-width", filePanelWidth);
  }, [filePanelWidth]);
  return { layouts, updateLayout, removeLayouts, filePanelWidth, setFilePanelWidth, persistWorkspaceLayout };
}
