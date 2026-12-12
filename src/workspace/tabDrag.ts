import type { WheelEvent } from "react";
import type { MousePoint } from "../hooks/useMouseDrag";
import type { DockSide } from "../utils/workspaceTabs";
import type { DropPosition } from "./layout";

export { useMouseDrag as useTabDrag } from "../hooks/useMouseDrag";

type MeasuredTab<T> = { key: T; rect: DOMRect };

function nearestTab<T>(point: MousePoint, tabs: MeasuredTab<T>[], tolerance: number) {
  let closest: { key: T; after: boolean; distance: number } | undefined;
  for (const { key, rect } of tabs) {
    if (point.clientY < rect.top - tolerance || point.clientY > rect.bottom + tolerance) continue;
    const left = Math.abs(point.clientX - rect.left);
    const right = Math.abs(point.clientX - rect.right);
    const distance = Math.min(left, right);
    if (!closest || distance < closest.distance) closest = { key, after: right < left, distance };
  }
  return closest;
}

export function measureRootTabs(element: HTMLElement, sourceId: string) {
  const tabs = Array.from(element.querySelectorAll<HTMLElement>("[data-root-tab-id]")).flatMap((label) => {
    const key = label.dataset.rootTabId;
    const tab = label.closest<HTMLElement>(".ant-tabs-tab");
    return key && key !== sourceId && tab ? [{ key, rect: tab.getBoundingClientRect() }] : [];
  });
  return (point: MousePoint) => nearestTab(point, tabs, 18);
}

export type WorkspaceDrop = DropPosition & { side: DockSide };
export function measureWorkspaceTabs(element: HTMLElement, sourceKey: string) {
  const sides = Array.from(element.querySelectorAll<HTMLElement>("[data-workspace-drop-side]")).map(
    (area) => ({
      side: area.dataset.workspaceDropSide as DockSide,
      rect: area.getBoundingClientRect(),
    }),
  );
  const tabs = Array.from(element.querySelectorAll<HTMLElement>("[data-workspace-tab-key]")).map((label) => ({
    key: label.dataset.workspaceTabKey!,
    side: label.dataset.workspaceTabSide as DockSide,
    rect: (label.closest(".ant-tabs-tab") ?? label).getBoundingClientRect(),
  }));
  return (point: MousePoint): WorkspaceDrop | undefined => {
    const area = sides.find(
      ({ rect }) =>
        point.clientX >= rect.left &&
        point.clientX <= rect.right &&
        point.clientY >= rect.top &&
        point.clientY <= rect.bottom,
    );
    if (!area) return;
    const closest = nearestTab(
      point,
      tabs.filter((tab) => tab.side === area.side),
      16,
    );
    if (closest?.key === sourceKey) return;
    return { side: area.side, targetKey: closest?.key, after: closest?.after };
  };
}

export function dragClassName(dragging: boolean, target: { after?: boolean } | undefined) {
  return (
    "workspace-tab-label" + (dragging ? " is-dragging" : "") + (target ? (target.after ? " drop-after" : " drop-before") : "")
  );
}

export function handleTabsHorizontalWheel(event: WheelEvent<HTMLElement>) {
  if (!(event.target instanceof Element)) return;
  const wrap = event.target.closest<HTMLElement>(".ant-tabs-nav-wrap");
  if (!wrap || wrap.closest(".ant-tabs") !== event.currentTarget) return;
  const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
  const next = Math.max(0, Math.min(wrap.scrollWidth - wrap.clientWidth, wrap.scrollLeft + delta));
  if (next === wrap.scrollLeft) return;
  event.preventDefault();
  event.stopPropagation();
  wrap.scrollLeft = next;
}
