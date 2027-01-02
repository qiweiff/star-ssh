import { useCallback, useEffect, useState } from "react";
import { readStoredValue, writeStoredValue } from "../../utils/appStorage";

const storageKey = "collapsed-connection-groups";

function loadCollapsed() {
  const stored = readStoredValue<unknown>(storageKey, []);
  return new Set<string>(Array.isArray(stored) ? stored.filter((name) => typeof name === "string") : []);
}

export function useGroupExpansion(query: string, reviewing: boolean) {
  // Only explicit collapses persist. New groups and new search results start open.
  const [saved, setSaved] = useState(loadCollapsed);
  const [temporary, setTemporary] = useState(new Set<string>());
  const filtered = !!query || reviewing;
  const collapsed = filtered ? temporary : saved;
  const setCollapsed = filtered ? setTemporary : setSaved;

  useEffect(() => { writeStoredValue(storageKey, [...saved]); }, [saved]);
  useEffect(() => {
    setTemporary((previous) => previous.size ? new Set() : previous);
  }, [query, reviewing]);

  function toggle(name: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  }

  const expand = useCallback((names: string[]) => {
    setSaved((previous) => {
      const next = new Set(previous);
      for (const name of names) next.delete(name);
      return next;
    });
  }, []);

  function rename(from: string, to: string) {
    setSaved((previous) => {
      const next = new Set(previous);
      next.delete(to);
      if (next.delete(from)) next.add(to);
      return next;
    });
  }

  return { filtered, collapsed, setCollapsed, toggle, expand, rename };
}
