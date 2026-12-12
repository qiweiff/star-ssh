export type DockerLocateState = {
  wasActive: boolean;
  pendingKey: string | null;
  highlightKey: string | null;
};

export function applyDockerLocateTransition(
  state: DockerLocateState,
  active: boolean,
): DockerLocateState {
  if (active === state.wasActive) {
    return state;
  }
  if (!active) {
    return {
      wasActive: false,
      pendingKey: state.pendingKey,
      highlightKey: null,
    };
  }
  if (state.pendingKey) {
    return {
      wasActive: true,
      pendingKey: null,
      highlightKey: state.pendingKey,
    };
  }
  return {
    wasActive: true,
    pendingKey: state.pendingKey,
    highlightKey: state.highlightKey,
  };
}

export function dockerLocateRowClass(matched: boolean) {
  return matched ? "docker-row-locate" : "";
}

export function dockerLocatePageIndex(itemIndex: number, pageSize: number) {
  if (itemIndex < 0 || pageSize <= 0) {
    return 1;
  }
  return Math.floor(itemIndex / pageSize) + 1;
}
