type Shortcut = "save" | "find";
type Target = {
  element: () => HTMLElement | null;
  enabled: () => boolean;
  handlers: Partial<Record<Shortcut, () => void>>;
};
const targets = new Set<Target>();
function onKeyDown(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.repeat ||
    !(event.ctrlKey || event.metaKey) ||
    event.altKey
  )
    return;
  const shortcut =
    event.key.toLowerCase() === "s"
      ? "save"
      : event.key.toLowerCase() === "f"
        ? "find"
        : null;
  if (!shortcut) return;
  const available = [...targets].filter(
    (target) => target.enabled() && target.element()?.getClientRects().length,
  );
  const focused = available.find((target) =>
    target.element()?.contains(event.target as Node),
  );
  const candidate = focused;
  const handler = candidate?.handlers[shortcut];
  if (!handler) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  handler();
}

export function registerWorkspaceShortcuts(target: Target) {
  if (!targets.size) {
    window.addEventListener("keydown", onKeyDown, true);
  }
  targets.add(target);
  return () => {
    targets.delete(target);
    if (!targets.size) {
      window.removeEventListener("keydown", onKeyDown, true);
    }
  };
}
