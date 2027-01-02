import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { SyncScheduler } from "../utils/syncScheduler";
import { appErrorMessage, errorText } from "../utils/errors";

export type SyncStatus = {
  username: string;
  server: string;
  mfa: boolean;
  revision: number;
  pending: number;
  lastSync: number;
  localError?: string;
  conflicts: { id: string; item: string; name: string }[];
};
export type Credentials = { server: string; username: string; password: string; code: string };
export type ConfigSync = ReturnType<typeof useConfigSync>;
export const serverKey = "star-ssh.sync.serverUrl";

export function useConfigSync(onApplied: (profileChanged: boolean) => void) {
  const applied = useRef(onApplied);
  applied.current = onApplied;
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [changeNumber, setChangeNumber] = useState(0);
  const scheduler = useRef<SyncScheduler | null>(null);
  const statusRead = useRef(0);

  const refresh = useCallback(async () => {
    const read = ++statusRead.current;
    const next = await invoke<SyncStatus | null>("sync_status");
    if (read === statusRead.current) {
      setStatus(next);
      scheduler.current?.enable(Boolean(next));
    }
    return next;
  }, []);

  const execute = useCallback(async <T>(action: string, params: Record<string, unknown> = {}) => {
    const result = await invoke<T>("sync_action", { action, params });
    return result;
  }, []);

  useEffect(() => {
    let disposed = false;
    let refreshTimer: ReturnType<typeof setTimeout>;
    const report = (cause: unknown) => {
      if (!disposed) setFailure(errorText(cause));
    };
    const clock = new SyncScheduler(async () => {
      setBusy(true);
      try {
        await execute("run");
        if (!disposed) setFailure(undefined);
      } catch (cause) {
        report(cause);
      } finally {
        if (!disposed) {
          try {
            await refresh();
          } catch (cause) {
            report(cause);
          }
          setBusy(false);
        }
      }
    });
    scheduler.current = clock;
    const focus = () => clock.focus(document.visibilityState === "visible" && document.hasFocus());
    const activity = (event: Event) => {
      if (event.isTrusted) clock.activity();
    };
    const network = () => clock.network(navigator.onLine);
    const configurationChanged = () => {
      setChangeNumber((n) => n + 1);
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => void refresh().catch(report), 300);
    };
    const listeners = [
      listen("sync-config-dirty", () => {
        if (!disposed) {
          clock.dirty();
          configurationChanged();
        }
      }),
      listen<boolean>("sync-config-applied", ({ payload }) => {
        if (!disposed) {
          configurationChanged();
          applied.current(payload);
        }
      }),
      getCurrentWindow().onFocusChanged(({ payload }) =>
        clock.focus(payload && document.visibilityState === "visible"),
      ),
    ];
    for (const listener of listeners) void listener.catch(report);
    focus();
    network();
    void refresh().catch(report);
    window.addEventListener("focus", focus);
    window.addEventListener("blur", focus);
    document.addEventListener("visibilitychange", focus);
    window.addEventListener("online", network);
    window.addEventListener("offline", network);
    const inputs = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"];
    for (const event of inputs) document.addEventListener(event, activity, { capture: true, passive: true });
    return () => {
      disposed = true;
      statusRead.current++;
      clock.enable(false);
      clearTimeout(refreshTimer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", focus);
      document.removeEventListener("visibilitychange", focus);
      window.removeEventListener("online", network);
      window.removeEventListener("offline", network);
      for (const event of inputs) document.removeEventListener(event, activity, true);
      for (const listener of listeners) void listener.then((unsubscribe) => unsubscribe()).catch(() => {});
    };
  }, [execute, refresh]);

  async function authenticate(values: Credentials, register: boolean) {
    const ok = await invoke<boolean>("sync_authenticate", { ...values, register });
    if (ok) {
      const s = await refresh();
      if (s) localStorage.setItem(serverKey, s.server);
      setFailure(undefined);
    }
    return ok;
  }

  const action = useCallback(async <T>(name: string, params: Record<string, unknown> = {}) => {
    // The connection list also reads local fingerprints when signed out.
    if (name === "hostKeys") return execute<T>(name, params);
    if (name === "logout") scheduler.current?.enable(false);
    try {
      const result = await execute<T>(name, params);
      if (name !== "history" && name !== "inspect") {
        await refresh();
        setFailure(undefined);
      }
      return result;
    } catch (cause) {
      setFailure(errorText(cause));
      await refresh().catch(() => {});
      throw cause;
    }
  }, [execute, refresh]);
  const error = failure === undefined ? "" : appErrorMessage(failure);
  return { status, busy, error, changeNumber, action, authenticate, run: () => scheduler.current?.run() };
}
