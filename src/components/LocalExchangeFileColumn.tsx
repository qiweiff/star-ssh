import { tr } from "../i18n";
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { Key } from "react";
import { Button, Checkbox, Input, Space, Tooltip, Typography } from "antd";
import { RefreshCw, Undo2 } from "lucide-react";
import type { LocalFileEntry, RemoteFileEntry } from "../types";
import { visibleDropRowPath, type DropUploadTarget } from "../utils/dragDrop";
import { formatFileSizeCell, formatFileTime } from "../utils/fileDisplay";
import { clickSelection } from "../utils/selection";
import type { PanelDataStatus } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import { FileTypeIcon } from "./FileTypeIcon";

type FileColumnProps<T extends LocalFileEntry | RemoteFileEntry> = {
  title: string;
  path: string;
  state: PanelDataStatus;
  items: T[];
  selectedKeys: Key[];
  onSelect: (keys: Key[]) => void;
  onPathChange: (path: string) => void;
  onOpenPath: () => void;
  onParent?: () => void;
  onRefresh: () => void;
  headerActions?: ReactNode;
  openPathLabel?: string;
  onOpenItem: (item: T) => void;
  onOpenContextMenu: (item: T, x: number, y: number) => void;
  onOpenDirectoryContextMenu?: (x: number, y: number) => void;
  listRef?: RefObject<HTMLDivElement | null>;
  dropTarget?: DropUploadTarget | null;
  openingPath?: string | null;
};

type DragSelectionState = {
  active: boolean;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  baseKeys: Key[];
};

const DRAG_SELECTION_THRESHOLD = 2;

export function LocalExchangeFileColumn<T extends LocalFileEntry | RemoteFileEntry>({
  title,
  path,
  state,
  items,
  selectedKeys,
  onSelect,
  onPathChange,
  onOpenPath,
  onParent,
  onRefresh,
  headerActions,
  openPathLabel,
  onOpenItem,
  onOpenContextMenu,
  onOpenDirectoryContextMenu,
  listRef: externalListRef,
  dropTarget,
  openingPath,
}: FileColumnProps<T>) {
  const internalListRef = useRef<HTMLDivElement | null>(null);
  const listRef = externalListRef ?? internalListRef;
  const dragSelectionRef = useRef<DragSelectionState | null>(null);
  const suppressNextClickRef = useRef(false);
  const [dragSelection, setDragSelection] = useState<DragSelectionState | null>(null);
  const [lastSelectedPath, setLastSelectedPath] = useState<string | null>(null);
  const currentItemPaths = items.map((item) => item.path);
  const currentSelectedCount = currentItemPaths.filter((path) => selectedKeys.includes(path)).length;
  const selectedPaths = selectedKeys.map(String);
  const dropRowPath = visibleDropRowPath(dropTarget, items);

  useEffect(() => {
    setLastSelectedPath(null);
  }, [path]);

  useEffect(() => {
    return () => {
      dragSelectionRef.current = null;
    };
  }, []);

  function applySelection(next: { selectedPaths: string[]; lastSelectedPath: string | null }) {
    onSelect(next.selectedPaths);
    setLastSelectedPath(next.lastSelectedPath);
  }

  function selectItem(item: T, event: MouseEvent) {
    applySelection(
      clickSelection(items, selectedPaths, lastSelectedPath, item.path, event),
    );
  }

  function beginDragSelection(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || isSelectionBlockedTarget(event.target)) {
      return;
    }

    const list = listRef.current;
    if (!list) {
      return;
    }

    const state: DragSelectionState = {
      active: false,
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      baseKeys: event.ctrlKey || event.metaKey ? selectedKeys : [],
    };
    dragSelectionRef.current = state;
  }

  function updateDragSelection(event: PointerEvent<HTMLDivElement>) {
    const state = dragSelectionRef.current;
    if (!state) {
      return;
    }

    const nextState = {
      ...state,
      active:
        state.active ||
        Math.abs(event.clientX - state.startX) > DRAG_SELECTION_THRESHOLD ||
        Math.abs(event.clientY - state.startY) > DRAG_SELECTION_THRESHOLD,
      currentX: event.clientX,
      currentY: event.clientY,
    };
    dragSelectionRef.current = nextState;

    if (!nextState.active) {
      return;
    }

    const list = listRef.current;
    if (list && !list.hasPointerCapture(event.pointerId)) {
      list.setPointerCapture(event.pointerId);
    }

    event.preventDefault();
    setDragSelection(nextState);
    onSelect(selectedKeysFromDragBox(nextState, list));
  }

  function endDragSelection(event: PointerEvent<HTMLDivElement>) {
    const state = dragSelectionRef.current;
    if (listRef.current?.hasPointerCapture(event.pointerId)) {
      listRef.current.releasePointerCapture(event.pointerId);
    }
    suppressNextClickRef.current = Boolean(state?.active);
    if (state?.active) {
      const keys = selectedKeysFromDragBox(state, listRef.current).map(String);
      const last = [...keys].reverse().find((key) => currentItemPaths.includes(key));
      if (last) {
        setLastSelectedPath(last);
      }
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 100);
    }
    dragSelectionRef.current = null;
    setDragSelection(null);
  }

  function selectedKeysFromDragBox(state: DragSelectionState, list: HTMLDivElement | null) {
    if (!list) {
      return state.baseKeys;
    }

    const box = dragBoxRect(state);
    const selectedFromBox = Array.from(list.querySelectorAll<HTMLElement>(".local-exchange-file-row[data-path]"))
      .filter((row) => rectsIntersect(box, row.getBoundingClientRect()))
      .map((row) => row.dataset.path)
      .filter((path): path is string => Boolean(path));

    return Array.from(new Set([...state.baseKeys, ...selectedFromBox]));
  }

  function handleListClick(event: MouseEvent<HTMLDivElement>) {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (!(event.target instanceof Element)) {
      return;
    }
    if (event.target.closest(".local-exchange-file-row[data-path]")) {
      return;
    }
    if (isSelectionBlockedTarget(event.target) || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    onSelect([]);
  }

  function handleRowClick(item: T, event: MouseEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (event.detail > 1 || isSelectionBlockedTarget(event.target)) {
      return;
    }
    selectItem(item, event);
  }

  const dragBox = dragSelection?.active ? dragBoxStyle(dragSelection, listRef.current) : undefined;

  return (
    <div className="local-exchange-column">
      <div className="local-exchange-column-header">
        <Typography.Text strong>{title}</Typography.Text>
        <Space.Compact size="small">
          {headerActions}
          <Tooltip title={tr("刷新")}>
            <Button size="small" aria-label={tr("刷新")} icon={<RefreshCw size={14} />} loading={state.loading} onClick={onRefresh} />
          </Tooltip>
        </Space.Compact>
      </div>
      <div className="local-exchange-path-row">
        <Tooltip title={tr("返回上一层")}>
          <Button
            size="small"
            aria-label={tr("返回上一层")}
            disabled={!onParent}
            icon={<Undo2 size={14} />}
            onClick={onParent}
          />
        </Tooltip>
        {openPathLabel ? (
          <Input.Search
            size="small"
            value={path}
            enterButton={openPathLabel}
            onChange={(event) => onPathChange(event.target.value)}
            onSearch={onOpenPath}
          />
        ) : (
          <Input
            size="small"
            value={path}
            onChange={(event) => onPathChange(event.target.value)}
            onPressEnter={onOpenPath}
          />
        )}
      </div>
      <div
        ref={listRef}
        className="local-exchange-file-list"
        aria-busy={state.loading}
        onPointerDown={beginDragSelection}
        onPointerMove={updateDragSelection}
        onPointerUp={endDragSelection}
        onPointerCancel={endDragSelection}
        onClick={handleListClick}
        onContextMenu={(event) => {
          if (
            !onOpenDirectoryContextMenu ||
            (event.target instanceof Element &&
              event.target.closest(".local-exchange-file-row:not(.local-exchange-file-header)"))
          ) {
            return;
          }
          event.preventDefault();
          onOpenDirectoryContextMenu(event.clientX, event.clientY);
        }}
      >
        <div className="local-exchange-file-row local-exchange-file-header">
          <span>
            <Tooltip title={currentSelectedCount === items.length && items.length > 0 ? tr("取消全选") : tr("全选")}>
              <Checkbox
                checked={items.length > 0 && currentSelectedCount === items.length}
                indeterminate={currentSelectedCount > 0 && currentSelectedCount < items.length}
                disabled={items.length === 0}
                onChange={(event) => {
                  onSelect(event.target.checked ? currentItemPaths : []);
                }}
              />
            </Tooltip>
          </span>
          <span>{tr("名称")}</span>
          <span>{tr("大小")}</span>
          <span>{tr("修改时间")}</span>
        </div>
        <PanelData state={state} label={tr("正在读取目录")} layout="list" empty={items.length ? undefined : tr("此目录为空")}>
          {items.map((item) => {
            const checked = selectedKeys.includes(item.path);
            return (
              <div
                className={`local-exchange-file-row${checked ? " is-selected" : ""}`}
                key={item.path}
                data-path={item.path}
                data-kind={item.kind}
                data-drop-target={dropRowPath === item.path ? "true" : undefined}
                onClick={(event) => handleRowClick(item, event)}
                onDoubleClick={(event) => {
                  if (isSelectionBlockedTarget(event.target)) {
                    return;
                  }
                  onOpenItem(item);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onOpenContextMenu(item, event.clientX, event.clientY);
                }}
              >
                <Checkbox
                  checked={checked}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => {
                    const nextPaths = event.target.checked
                      ? [...selectedPaths, item.path]
                      : selectedPaths.filter((selectedPath) => selectedPath !== item.path);
                    applySelection({
                      selectedPaths: nextPaths,
                      lastSelectedPath: item.path,
                    });
                  }}
                />
                <Tooltip title={item.path}>
                  <button className="local-exchange-file-name" type="button">
                    <FileTypeIcon file={item} loading={openingPath === item.path} />
                    <span>{item.name}</span>
                  </button>
                </Tooltip>
                <span>{formatFileSizeCell(item)}</span>
                <span>{formatFileTime(item.modifiedAt)}</span>
              </div>
            );
          })}
        </PanelData>
        {dragBox ? <div className="local-exchange-selection-box" style={dragBox} /> : null}
      </div>
    </div>
  );
}

function isSelectionBlockedTarget(target: EventTarget) {
  return (
    target instanceof Element &&
    Boolean(target.closest("input, textarea, [contenteditable='true'], .ant-checkbox, .local-exchange-file-header"))
  );
}

function dragBoxRect(state: DragSelectionState): DOMRect {
  const left = Math.min(state.startX, state.currentX);
  const top = Math.min(state.startY, state.currentY);
  const right = Math.max(state.startX, state.currentX);
  const bottom = Math.max(state.startY, state.currentY);
  return DOMRect.fromRect({ x: left, y: top, width: right - left, height: bottom - top });
}

function dragBoxStyle(state: DragSelectionState, container: HTMLElement | null) {
  const box = dragBoxRect(state);
  const containerRect = container?.getBoundingClientRect();
  return {
    left: box.left - (containerRect?.left ?? 0) + (container?.scrollLeft ?? 0),
    top: box.top - (containerRect?.top ?? 0) + (container?.scrollTop ?? 0),
    width: box.width,
    height: box.height,
  };
}

function rectsIntersect(a: DOMRect, b: DOMRect) {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}
