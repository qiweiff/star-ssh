export function rangeSelection<T extends { path: string }>(
  items: T[],
  startPath: string,
  endPath: string,
) {
  const startIndex = items.findIndex((item) => item.path === startPath);
  const endIndex = items.findIndex((item) => item.path === endPath);
  if (startIndex < 0 || endIndex < 0) {
    return [endPath];
  }

  const [from, to] = startIndex < endIndex ? [startIndex, endIndex] : [endIndex, startIndex];
  return items.slice(from, to + 1).map((item) => item.path);
}

export function clickSelection<T extends { path: string }>(
  items: T[],
  selectedPaths: string[],
  lastSelectedPath: string | null,
  clickedPath: string,
  modifiers: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
) {
  if (modifiers.shiftKey && lastSelectedPath) {
    return {
      selectedPaths: rangeSelection(items, lastSelectedPath, clickedPath),
      lastSelectedPath,
    };
  }

  if (modifiers.ctrlKey || modifiers.metaKey) {
    return {
      selectedPaths: selectedPaths.includes(clickedPath)
        ? selectedPaths.filter((path) => path !== clickedPath)
        : [...selectedPaths, clickedPath],
      lastSelectedPath: clickedPath,
    };
  }

  return {
    selectedPaths: [clickedPath],
    lastSelectedPath: clickedPath,
  };
}

export function normalizeDragPosition(x: number, y: number) {
  const scale = window.devicePixelRatio || 1;
  return { x: x / scale, y: y / scale };
}

export function dragPositionCandidates(x: number, y: number) {
  const direct = { x, y };
  const normalized = normalizeDragPosition(x, y);
  if (Math.abs(direct.x - normalized.x) < 0.5 && Math.abs(direct.y - normalized.y) < 0.5) {
    return [direct];
  }
  return window.devicePixelRatio > 1 ? [normalized, direct] : [direct, normalized];
}
