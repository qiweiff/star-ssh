import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerWorkspaceShortcuts } from "./workspaceShortcuts";

let target: EventTarget;
const disposers: (() => void)[] = [];
beforeEach(() => {
  target = new EventTarget();
  vi.stubGlobal("window", target);
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
});
function element() {
  const node = {
    contains: (other: unknown) => other === node,
    getClientRects: () => [1],
  };
  return node as unknown as HTMLElement;
}
function press(node: HTMLElement, key: string) {
  const event = new Event("keydown", { cancelable: true });
  Object.defineProperty(event, "target", { value: node });
  Object.assign(event, {
    key,
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    repeat: false,
  });
  target.dispatchEvent(event);
}
it("saves only the focused visible editor, never a hidden or another visible editor", () => {
  const a = element(),
    b = element(),
    hidden = element();
  const saves = [vi.fn(), vi.fn(), vi.fn()];
  [a, b, hidden].forEach((node, i) =>
    disposers.push(
      registerWorkspaceShortcuts({
        element: () => node,
        enabled: () => i !== 2,
        handlers: { save: saves[i] },
      }),
    ),
  );
  press(a, "s");
  expect(saves[0]).toHaveBeenCalledTimes(1);
  expect(saves[1]).not.toHaveBeenCalled();
  expect(saves[2]).not.toHaveBeenCalled();
  press(hidden, "s");
  press(element(), "s");
  expect(saves[0]).toHaveBeenCalledTimes(1);
  expect(saves[2]).not.toHaveBeenCalled();
});
it("handles find exactly once and leaves another control's Ctrl+F alone", () => {
  const terminal = element(),
    find = vi.fn();
  disposers.push(
    registerWorkspaceShortcuts({
      element: () => terminal,
      enabled: () => true,
      handlers: { find },
    }),
  );
  press(terminal, "f");
  press(element(), "f");
  expect(find).toHaveBeenCalledTimes(1);
});
