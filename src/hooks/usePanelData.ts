import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { appErrorMessage } from "../utils/errors";
import { useWorkspaceActive } from "../utils/workspaceActivity";

export type PanelDataStatus<T = unknown> = {
  data?: T;
  loading: boolean;
  loaded: boolean;
  error?: string;
  refresh: () => Promise<void>;
};

type Snapshot<T> = {
  data?: T;
  error?: string;
  loading: boolean;
};

// The scope identifies the data source. An undefined scope disables reads.
export function usePanelData<T>(
  scope: object | string | undefined,
  load: () => Promise<T>,
  { pollMs, auto = true, refreshKey }: { pollMs?: number; auto?: boolean; refreshKey?: string | number } = {},
) {
  const active = useWorkspaceActive();
  const lifetime = useMemo(
    () => ({
      mounted: false,
      started: false,
      refreshKey: undefined as string | number | undefined,
      request: undefined as object | undefined,
    }),
    [scope],
  );
  const [snapshot, setSnapshot] = useState<Snapshot<T> & { lifetime: typeof lifetime }>();
  const current = snapshot?.lifetime === lifetime ? snapshot : undefined;

  useLayoutEffect(() => {
    lifetime.mounted = true;
    return () => {
      lifetime.mounted = false;
      lifetime.started = false;
      lifetime.request = undefined;
    };
  }, [lifetime]);

  const run = useCallback(async (background: boolean, read = load) => {
    if (scope === undefined || !lifetime.mounted || (background && lifetime.request)) return;

    // A refresh after a write must win over any read already in flight.
    const request = {};
    lifetime.request = request;
    lifetime.started = true;
    setSnapshot((previous) => {
      const current = previous?.lifetime === lifetime ? previous : undefined;
      if (background && current?.data !== undefined) return previous;
      return { lifetime, data: current?.data, loading: true };
    });
    try {
      const data = await read();
      if (lifetime.request !== request) return;
      setSnapshot({ lifetime, data, loading: false });
    } catch (error) {
      if (lifetime.request !== request) return;
      setSnapshot((previous) => ({
        lifetime,
        data: previous?.lifetime === lifetime ? previous.data : undefined,
        error: appErrorMessage(error),
        loading: false,
      }));
    } finally {
      if (lifetime.request === request) lifetime.request = undefined;
    }
  }, [lifetime, load, scope]);

  const refresh = useCallback((read?: () => Promise<T>) => run(false, read), [run]);

  useEffect(() => {
    if (!auto || !active || scope === undefined) return;
    if (lifetime.started && lifetime.refreshKey === refreshKey) return;
    lifetime.refreshKey = refreshKey;
    void refresh();
  }, [active, auto, lifetime, refresh, refreshKey, scope]);

  useEffect(() => {
    if (scope === undefined || !active || !pollMs) return;
    const timer = window.setInterval(() => void run(true), pollMs);
    return () => window.clearInterval(timer);
  }, [active, pollMs, run, scope]);

  const setData = useCallback((update: T | ((previous: T) => T)) => {
    if (scope === undefined || !lifetime.mounted) return;
    lifetime.started = true;
    lifetime.request = undefined;
    setSnapshot((previous) => {
      if (typeof update !== "function") return { lifetime, data: update, loading: false };
      if (previous?.lifetime !== lifetime || previous.data === undefined) return previous;
      return { lifetime, data: (update as (previous: T) => T)(previous.data), loading: false };
    });
  }, [lifetime, scope]);

  const loaded = current?.data !== undefined;
  const loading = current?.loading ?? (scope !== undefined && !loaded);
  return { data: current?.data, loaded, loading, error: current?.error, refresh, setData };
}
