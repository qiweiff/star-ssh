import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";

export function useTauriEvent<T>(name: string, handle: (payload: T) => void) {
  const latest = useRef(handle);
  latest.current = handle;
  useEffect(() => {
    let active = true;
    const subscription = listen<T>(name, ({ payload }) => {
      if (active) latest.current(payload);
    });
    return () => {
      active = false;
      void subscription.then((unlisten) => unlisten());
    };
  }, [name]);
}
