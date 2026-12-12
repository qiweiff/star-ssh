import { describe, expect, it } from "vitest";
import {
  applyDockerLocateTransition,
  dockerLocatePageIndex,
  dockerLocateRowClass,
  type DockerLocateState,
} from "./dockerLocate";

function locate(state: DockerLocateState, active: boolean) {
  return applyDockerLocateTransition(state, active);
}

describe("docker locate", () => {
  it("highlights the pending row when a list becomes active again", () => {
    let state: DockerLocateState = {
      wasActive: true,
      pendingKey: "nginx-prod",
      highlightKey: null,
    };
    state = locate(state, false);
    expect(state).toEqual({
      wasActive: false,
      pendingKey: "nginx-prod",
      highlightKey: null,
    });
    state = locate(state, true);
    expect(state).toEqual({
      wasActive: true,
      pendingKey: null,
      highlightKey: "nginx-prod",
    });
  });

  it("does not highlight when returning without a pending item", () => {
    let state: DockerLocateState = {
      wasActive: true,
      pendingKey: null,
      highlightKey: "old",
    };
    state = locate(state, false);
    expect(state.highlightKey).toBeNull();
    state = locate(state, true);
    expect(state.highlightKey).toBeNull();
    expect(state.pendingKey).toBeNull();
  });

  it("keeps a pending key while the list is hidden so a later return can still locate it", () => {
    const hidden = locate(
      { wasActive: true, pendingKey: "web", highlightKey: null },
      false,
    );
    expect(hidden.pendingKey).toBe("web");
    const stillHidden = locate(hidden, false);
    expect(stillHidden.pendingKey).toBe("web");
  });

  it("replays highlight for a newly opened item after a previous locate", () => {
    let state: DockerLocateState = {
      wasActive: true,
      pendingKey: null,
      highlightKey: "nginx",
    };
    state = locate(state, false);
    state = { ...state, pendingKey: "redis" };
    state = locate(state, true);
    expect(state.highlightKey).toBe("redis");
  });

  it("builds the locate row class only for the matching row", () => {
    expect(dockerLocateRowClass(true)).toBe("docker-row-locate");
    expect(dockerLocateRowClass(false)).toBe("");
  });

  it("maps a filtered index onto the paginated page", () => {
    expect(dockerLocatePageIndex(0, 12)).toBe(1);
    expect(dockerLocatePageIndex(11, 12)).toBe(1);
    expect(dockerLocatePageIndex(12, 12)).toBe(2);
    expect(dockerLocatePageIndex(-1, 12)).toBe(1);
    expect(dockerLocatePageIndex(3, 0)).toBe(1);
  });
});
