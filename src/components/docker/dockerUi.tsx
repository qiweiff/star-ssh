import { tr } from "../../i18n";
import { RefreshCw } from "lucide-react";
import { Button, Input, Select, Switch } from "antd";
import { Children, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { applyDockerLocateTransition } from "./dockerLocate";
import type { DockerContainerState } from "../../types";
import type { DockerStatusFilter } from "./types";
import { WorkspacePage } from "../WorkspacePage";

export { WorkspacePageToolbar as DockerToolbar } from "../WorkspacePage";

export function useDockerRequest<T, Args extends unknown[] = []>(
  request: (...args: Args) => Promise<T>,
  getKey?: (...args: Args) => unknown,
) {
  const inFlight = useRef<{ key: unknown; promise: Promise<T> } | null>(null);
  const requestIdentity = useRef(request);
  if (requestIdentity.current !== request) {
    requestIdentity.current = request;
    inFlight.current = null;
  }
  return useCallback(async (...args: Args) => {
    const key = getKey?.(...args);
    if (inFlight.current && Object.is(inFlight.current.key, key)) {
      return inFlight.current.promise;
    }
    const current = request(...args);
    const entry = { key, promise: current };
    inFlight.current = entry;
    try {
      return await current;
    } finally {
      if (inFlight.current === entry) {
        inFlight.current = null;
      }
    }
  }, [getKey, request]);
}

export function useDockerReturnHighlight(active: boolean, onHighlight?: (key: string) => void) {
  const pendingKeyRef = useRef<string | null>(null);
  const wasActiveRef = useRef(active);
  const highlightKeyRef = useRef<string | null>(null);
  const onHighlightRef = useRef(onHighlight);
  const tableRef = useRef<HTMLDivElement | null>(null);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  highlightKeyRef.current = highlightKey;
  onHighlightRef.current = onHighlight;

  const markOpened = useCallback((key: string) => {
    pendingKeyRef.current = key;
  }, []);

  useLayoutEffect(() => {
    const next = applyDockerLocateTransition(
      {
        wasActive: wasActiveRef.current,
        pendingKey: pendingKeyRef.current,
        highlightKey: highlightKeyRef.current,
      },
      active,
    );
    wasActiveRef.current = next.wasActive;
    pendingKeyRef.current = next.pendingKey;
    if (next.highlightKey === highlightKeyRef.current) {
      return;
    }
    setHighlightKey(next.highlightKey);
    if (next.highlightKey) {
      onHighlightRef.current?.(next.highlightKey);
    }
  }, [active]);

  useEffect(() => {
    if (!active || !highlightKey) {
      return;
    }
    let cancelled = false;
    let attempts = 0;
    let timeoutId = 0;
    let frameId = 0;
    const tryScroll = () => {
      if (cancelled) {
        return;
      }
      const row = tableRef.current?.querySelector<HTMLElement>("tr.docker-row-locate");
      if (row) {
        row.scrollIntoView({ block: "center", behavior: "auto" });
        return;
      }
      if (attempts >= 24) {
        return;
      }
      attempts += 1;
      if (attempts < 8) {
        frameId = window.requestAnimationFrame(tryScroll);
      } else {
        timeoutId = window.setTimeout(tryScroll, 50);
      }
    };
    tryScroll();
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frameId);
      window.clearTimeout(timeoutId);
    };
  }, [active, highlightKey]);

  return { markOpened, highlightKey, tableRef };
}

export function DockerEntityLink({
  children,
  leading,
  onOpen,
}: {
  children: ReactNode;
  leading?: ReactNode;
  onOpen: () => void;
}) {
  const mouseDownAt = useRef<{ x: number; y: number } | null>(null);

  function openFromClick(event: MouseEvent<HTMLSpanElement>) {
    const start = mouseDownAt.current;
    mouseDownAt.current = null;
    const dragged = Boolean(start && (Math.abs(event.clientX - start.x) > 3 || Math.abs(event.clientY - start.y) > 3));
    const selection = window.getSelection();
    if (dragged || (selection && !selection.isCollapsed && selection.toString().trim())) {
      return;
    }
    onOpen();
  }

  function openFromKeyboard(event: KeyboardEvent<HTMLSpanElement>) {
    if (event.key !== "Enter" && event.key !== " ") {
      return;
    }
    event.preventDefault();
    onOpen();
  }

  return (
    <span
      className="docker-entity-link"
      role="link"
      tabIndex={0}
      onMouseDown={(event) => {
        mouseDownAt.current = { x: event.clientX, y: event.clientY };
      }}
      onClick={openFromClick}
      onKeyDown={openFromKeyboard}
    >
      {leading}
      <span>{children}</span>
    </span>
  );
}

export function DockerPortList({ ports }: { ports: string[] }) {
  if (!ports.length) {
    return <span>-</span>;
  }
  return (
    <div className="docker-port-list">
      {ports.map((port, index) => (
        <span className="docker-port-item" key={`${port}:${index}`}>
          {port}
        </span>
      ))}
    </div>
  );
}

export function DockerListControls({
  keyword,
  status,
  autoRefresh,
  loading,
  onKeyword,
  onStatus,
  onRefresh,
  onAutoRefresh,
  extra,
  showStatus = true,
}: {
  keyword: string;
  status: DockerStatusFilter;
  autoRefresh: boolean;
  loading: boolean;
  onKeyword: (value: string) => void;
  onStatus: (value: DockerStatusFilter) => void;
  onRefresh: () => void;
  onAutoRefresh: (value: boolean) => void;
  extra?: ReactNode;
  showStatus?: boolean;
}) {
  return (
    <div className="docker-list-controls">
      <Input.Search
        allowClear
        size="small"
        placeholder={tr("搜索")}
        value={keyword}
        onChange={(event) => onKeyword(event.target.value)}
      />
      {showStatus ? (
        <Select
          size="small"
          className="docker-status-filter"
          value={status}
          options={[
            { label: tr("全部"), value: "all" },
            { label: tr("运行中"), value: "running" },
            { label: tr("已停止"), value: "stopped" },
          ]}
          onChange={onStatus}
        />
      ) : null}
      <Switch
        size="small"
        checked={autoRefresh}
        onChange={onAutoRefresh}
        checkedChildren={tr("自动")}
        unCheckedChildren={tr("手动")}
      />
      <Button size="small" icon={<RefreshCw size={13} />} loading={loading} onClick={onRefresh} />
      {extra}
    </div>
  );
}

export function StateDot({ state }: { state: DockerContainerState }) {
  return <span className={`docker-state-dot is-${state}`} />;
}

export function DockerPage({ children }: { children: ReactNode }) {
  const items = Children.toArray(children);
  const header = items[0];
  const body = items.slice(1);
  return (
    <WorkspacePage header={header} classNames={{ root: "docker-page", header: "docker-page-header", body: "docker-page-body" }}>
      {body.length ? body : null}
    </WorkspacePage>
  );
}
