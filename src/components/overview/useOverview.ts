import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload } from "../../types";
import { appErrorMessage, errorText } from "../../utils/errors";
import { useWorkspaceVisible } from "../../utils/workspaceActivity";
import { appendSample, type OverviewSample } from "./metrics";

type Snapshot = {
  history: OverviewSample[];
  details?: OverviewSample["details"];
  updatedAt: number;
  error?: string;
};

export function useOverview(connection: ConnectionPayload, interval: number) {
  const visible = useWorkspaceVisible();
  const [snapshot, setSnapshot] = useState<Snapshot>({ history: [], updatedAt: 0 });
  const [refreshing, setRefreshing] = useState(false);
  const manualRead = useRef<() => void>(undefined);
  const pending = useRef<Promise<OverviewSample>>(undefined);
  const reset = useRef(true);
  const lastDetails = useRef(-Infinity);

  useEffect(() => {
    if (!visible) {
      reset.current = true;
      return;
    }
    let stopped = false;
    let timer: number;
    async function read(manual = false) {
      if (pending.current || stopped) return;
      window.clearTimeout(timer);
      if (manual) setRefreshing(true);
      const started = performance.now();
      const initial = reset.current;
      const details = manual || initial || started - lastDetails.current >= 30_000;
      let delay = interval;
      try {
        pending.current = invoke<OverviewSample>("get_star_ssh_overview", { request: { connection }, details });
        const { details: info, ...sample } = await pending.current;
        if (stopped) return;
        const updatedAt = Date.now();
        if (info) lastDetails.current = started;
        reset.current = false;
        setSnapshot((previous) => ({
          history: appendSample(previous.history, { ...sample, baseline: initial }),
          details: info ?? previous.details,
          updatedAt,
        }));
        if (initial) delay = 500;
      } catch (error) {
        if (stopped) return;
        reset.current = true;
        setSnapshot((previous) => ({ ...previous, error: errorText(error) }));
        delay = Math.max(5000, interval);
      } finally {
        pending.current = undefined;
        if (!stopped) {
          setRefreshing(false);
          const elapsed = performance.now() - started;
          timer = window.setTimeout(() => void read(), Math.max(500, delay - elapsed));
        }
      }
    }

    manualRead.current = () => void read(true);
    // A channel may still be finishing when the user switches back. Discard
    // that response and wait for it before starting a new SSH command.
    const start = () => {
      if (!stopped) timer = window.setTimeout(() => void read(), 0);
    };
    if (pending.current) void pending.current.then(start, start);
    else start();
    return () => {
      stopped = true;
      manualRead.current = undefined;
      window.clearTimeout(timer);
    };
  }, [connection, interval, visible]);

  return { ...snapshot, error: snapshot.error && appErrorMessage(snapshot.error), refreshing, refresh: () => manualRead.current?.() };
}
