import { localizeMessage, tr } from "../i18n";
import { createPortal } from "react-dom";
import { TerminalScriptDraft, TerminalScriptLibrary, type TerminalScripts } from "./TerminalScriptLibrary";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { TerminalOutput } from "../utils/terminalOutput";
import { registerWorkspaceShortcuts } from "../utils/workspaceShortcuts";
import { useWorkspaceActive } from "../utils/workspaceActivity";
import { needsPasteConfirmation } from "../utils/terminalPaste";
import { registerTerminalFileDrop } from "../utils/remoteFileDrag";
import { terminalPathArguments } from "../workspace/terminalCommands";
import { terminalFileLinks } from "../workspace/terminalLinks";
import type { RemoteFilePosition } from "../types";
import { App as AntApp, Button, Input, Space, Tooltip } from "antd";
import {
  ArrowDown,
  ArrowUp,
  ChevronsLeft,
  ChevronsRight,
  ClipboardPaste,
  Copy,
  OctagonX,
  Search,
  X,
} from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";
import type { IDisposable } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { copyTextToClipboard } from "../utils/clipboard";
import { useScopedModal } from "../utils/tabScopedModal";
import { getWorkbenchTheme, useWorkbenchTheme } from "../theme/appearance";
import { workspaceFont } from "../theme/palettes";

type TerminalPanelProps = {
  connected: boolean;
  focusRequest?: number;
  output: TerminalOutput;
  helperStatus?: ReactNode;
  toolsHost?: HTMLElement | null;
  scripts: TerminalScripts;
  onOpenLocation?: (location: RemoteFilePosition) => void;
  onSend: (data: string) => void | Promise<void>;
  onInterrupt: () => void | Promise<void>;
  onActivate: () => void;
  onTerminalFocus: () => void;
  onResize?: (cols: number, rows: number) => void | Promise<void>;
};

export function TerminalPanel({
  connected,
  focusRequest,
  output,
  helperStatus,
  toolsHost,
  scripts,
  onOpenLocation,
  onSend,
  onInterrupt,
  onActivate,
  onTerminalFocus,
  onResize,
}: TerminalPanelProps) {
  const { message } = AntApp.useApp();
  const theme = useWorkbenchTheme();
  const modal = useScopedModal();
  const paneRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const active = useWorkspaceActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const onActivateRef = useRef(onActivate);
  onActivateRef.current = onActivate;
  const openLocationRef = useRef(onOpenLocation);
  openLocationRef.current = onOpenLocation;
  const pasteRef = useRef<(text: string) => void>(() => {});
  const pastePendingRef = useRef(false);
  const connectedRef = useRef(connected);
  const onSendRef = useRef(onSend);
  const onResizeRef = useRef(onResize);
  const lastSentTerminalSizeRef = useRef<{ cols: number; rows: number } | null>(
    null,
  );
  const [searchVisible, setSearchVisible] = useState(false);
  const [toolsCollapsed, setToolsCollapsed] = useState(false);
  useEffect(() => {
    if (!scripts.open) return;
    setToolsCollapsed(false);
    setSearchVisible(false);
  }, [scripts.open]);
  const [searchQuery, setSearchQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchVisibleRef = useRef(false);

  useEffect(() => {
    connectedRef.current = connected;
  }, [connected]);

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    return registerTerminalFileDrop(pane, connected && active ? (paths) => {
      const text = terminalPathArguments(paths);
      if (text === null) {
        void message.warning(tr("路径包含终端控制字符，无法直接填入"));
        return;
      }
      pasteRef.current(text);
    } : null);
  }, [active, connected, message]);

  useEffect(() => {
    onSendRef.current = onSend;
  }, [onSend]);

  useEffect(() => {
    if (active) onActivateRef.current();
  }, [active]);

  useEffect(() => {
    onResizeRef.current = onResize;
  }, [onResize]);

  function notifyTerminalResize(cols: number, rows: number) {
    if (cols <= 0 || rows <= 0) {
      return;
    }

    if (!connectedRef.current) {
      void onResizeRef.current?.(cols, rows);
      return;
    }

    const lastSent = lastSentTerminalSizeRef.current;
    if (lastSent?.cols === cols && lastSent.rows === rows) {
      return;
    }

    lastSentTerminalSizeRef.current = { cols, rows };
    void onResizeRef.current?.(cols, rows);
  }

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const terminal = new Terminal({
      allowProposedApi: false,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: "block",
      ...workspaceFont,
      lineHeight: 1.35,
      scrollback: 5000,
      minimumContrastRatio: 4.5,
      theme: getWorkbenchTheme().terminal,
    });
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const disposables: IDisposable[] = [];

    terminal.loadAddon(fitAddon);
    terminal.loadAddon(searchAddon);
    disposables.push(terminal.registerLinkProvider({
      provideLinks(y, callback) {
        const line = terminal.buffer.active.getLine(y - 1);
        callback(line && connectedRef.current && openLocationRef.current
          ? terminalFileLinks(line, y, (location) => {
              if (activeRef.current && connectedRef.current) openLocationRef.current?.(location);
            })
          : undefined);
      },
    }));
    terminal.open(container);
    if (activeRef.current) terminal.focus();
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

    // Intercept Ctrl+F / Esc before xterm consumes it
    terminal.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type !== "keydown") return true;
      if (event.key === "Escape" && searchVisibleRef.current) {
        event.preventDefault();
        closeSearch();
        return false;
      }
      return true;
    });

    disposables.push(
      terminal.onData((data) => {
        if (connectedRef.current) {
          void onSendRef.current(data);
        }
      }),
    );
    disposables.push(
      terminal.onResize(({ cols, rows }) => {
        notifyTerminalResize(cols, rows);
      }),
    );

    const fitTerminal = () => {
      const rect = container.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20) {
        return;
      }
      try {
        fitAddon.fit();
      } catch {
        // xterm can throw while the container is temporarily hidden during tab switches.
      }
    };
    const resizeObserver = new ResizeObserver(() => fitTerminal());
    resizeObserver.observe(container);
    fitTerminal();
    requestAnimationFrame(fitTerminal);

    return () => {
      resizeObserver.disconnect();
      disposables.forEach((disposable) => disposable.dispose());
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.theme = theme.terminal;
  }, [theme]);

  useEffect(() => {
    if (!connected) {
      lastSentTerminalSizeRef.current = null;
      return;
    }

    requestAnimationFrame(() => {
      const terminal = terminalRef.current;
      const fitAddon = fitAddonRef.current;
      if (!terminal) {
        return;
      }

      try {
        fitAddon?.fit();
      } catch {
        // xterm can throw while the container is temporarily hidden during tab switches.
      }

      notifyTerminalResize(terminal.cols, terminal.rows);
    });
  }, [connected]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.reset();
    return output.subscribe((chunk) => terminal.write(chunk));
  }, [output]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handlePaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (text) pasteRef.current(text);
    };
    container.addEventListener("paste", handlePaste, true);
    return () => container.removeEventListener("paste", handlePaste, true);
  }, []);

  // Keep ref in sync for xterm custom key handler (which has stale closure)
  useEffect(() => {
    searchVisibleRef.current = searchVisible;
  }, [searchVisible]);

  useEffect(
    () =>
      registerWorkspaceShortcuts({
        element: () =>
          containerRef.current?.closest<HTMLElement>(".terminal-pane") ?? null,
        enabled: () => activeRef.current,
        handlers: {
          find: () => {
            if (searchVisibleRef.current) closeSearch();
            else setSearchVisible(true);
          },
        },
      }),
    [],
  );

  function doFind(query: string) {
    if (query) {
      searchAddonRef.current?.findNext(query, { incremental: false });
    }
  }

  function stepFind(direction: "next" | "previous") {
    if (!searchQuery) return;
    if (direction === "next") {
      searchAddonRef.current?.findNext(searchQuery, { incremental: false });
    } else {
      searchAddonRef.current?.findPrevious(searchQuery, { incremental: false });
    }
  }

  function closeSearch() {
    setSearchVisible(false);
    setSearchQuery("");
    terminalRef.current?.focus();
  }

  useEffect(() => {
    if (!focusRequest) return;
    const frame = requestAnimationFrame(() => {
      if (activeRef.current) terminalRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequest]);

  function focusTerminal() {
    terminalRef.current?.focus();
  }

  async function copySelection() {
    const selectedText = terminalRef.current?.getSelection() ?? "";
    if (!selectedText) {
      message.info(tr("请先选中要复制的内容"));
      focusTerminal();
      return;
    }

    await copyTextToClipboard(selectedText);
    message.success(tr("已复制"));
    focusTerminal();
  }

  function pasteText(text: string) {
    if (!connectedRef.current || !text || pastePendingRef.current) return;
    const paste = () => {
      if (connectedRef.current) terminalRef.current?.paste(text);
      focusTerminal();
    };
    if (needsPasteConfirmation(text)) {
      pastePendingRef.current = true;
      const lines = text.split(/\r\n|\r|\n/);
      modal.confirm({
        title: tr("粘贴含换行的内容到终端？"),
        content: (
          <pre className="terminal-paste-preview">
            {lines.slice(0, 6).join("\n")}
            {lines.length > 6 ? "\n…" : ""}
          </pre>
        ),
        okText: tr("确认粘贴"),
        cancelText: tr("取消"),
        onOk: () => {
          pastePendingRef.current = false;
          paste();
        },
        onCancel: () => {
          pastePendingRef.current = false;
        },
        afterClose: () => {
          pastePendingRef.current = false;
        },
      });
    } else {
      paste();
    }
  }
  pasteRef.current = pasteText;

  async function pasteToTerminal() {
    if (!connectedRef.current) return;
    try {
      pasteText(await navigator.clipboard.readText());
    } catch (error) {
      message.error(localizeMessage(String(error)));
    }
  }

  async function sendInterrupt() {
    if (!connected) {
      return;
    }

    await onInterrupt();
    focusTerminal();
  }

  async function handleContextMenu(event: React.MouseEvent<HTMLElement>) {
    event.preventDefault();

    if (terminalRef.current?.hasSelection()) {
      await copySelection();
      return;
    }

    await pasteToTerminal();
  }

  const toggleToolsLabel = toolsCollapsed ? tr("展开终端工具栏") : tr("收起终端工具栏");

  const actions = (
    <Space className={toolsHost ? "terminal-inline-actions" : "terminal-floating-actions"} size={toolsHost ? 2 : 8}>
      {!toolsCollapsed && (
        <>
          <TerminalScriptLibrary
            {...scripts}
            inline={Boolean(toolsHost)}
            onFocusTerminal={focusTerminal}
          />
          <Tooltip title={tr("搜索 Ctrl+F")}>
            <Button
              type={toolsHost ? "text" : "default"}
              size="small"
              aria-label={tr("搜索")}
              onClick={() => setSearchVisible((v) => !v)}
            >
              <Search size={16} />
            </Button>
          </Tooltip>
          <Tooltip title={tr("复制选中")}>
            <Button
              type={toolsHost ? "text" : "default"}
              size="small"
              aria-label={tr("复制选中")}
              onClick={() => void copySelection()}
            >
              <Copy size={16} />
            </Button>
          </Tooltip>
          <Tooltip title={tr("粘贴到终端")}>
            <Button
              type={toolsHost ? "text" : "default"}
              size="small"
              aria-label={tr("粘贴到终端")}
              disabled={!connected}
              onClick={() => void pasteToTerminal()}
            >
              <ClipboardPaste size={16} />
            </Button>
          </Tooltip>
          <Tooltip title={tr("中断 Ctrl+C")}>
            <Button
              type={toolsHost ? "text" : "default"}
              size="small"
              aria-label={tr("中断 Ctrl+C")}
              disabled={!connected}
              onClick={() => void sendInterrupt()}
            >
              <OctagonX size={16} />
            </Button>
          </Tooltip>
        </>
      )}
      <Tooltip title={toggleToolsLabel}>
        <Button
          type={toolsHost ? "text" : "default"}
          size="small"
          aria-label={toggleToolsLabel}
          aria-expanded={!toolsCollapsed}
          icon={toolsCollapsed ? <ChevronsLeft size={16} /> : <ChevronsRight size={16} />}
          onClick={() => {
            if (!toolsCollapsed && searchVisible) closeSearch();
            setToolsCollapsed(!toolsCollapsed);
          }}
        />
      </Tooltip>
    </Space>
  );

  return (
    <div className="terminal-pane" ref={paneRef} onFocus={onTerminalFocus}>
      <section className={`terminal-card${toolsCollapsed ? " tools-collapsed" : ""}`}>
        {toolsHost ? createPortal(actions, toolsHost) : actions}

        {helperStatus && <div className="terminal-helper-status">{helperStatus}</div>}

        {searchVisible && (
          <div className="terminal-search-bar">
            <Input
              ref={inputRef as React.Ref<any>}
              size="small"
              placeholder={tr("搜索...")}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                doFind(e.target.value);
              }}
              onPressEnter={() => stepFind("next")}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  closeSearch();
                }
              }}
              prefix={<Search size={14} />}
              suffix={
                <Space size={2}>
                  <Button
                    size="small"
                    type="text"
                    icon={<ArrowDown size={14} />}
                    onClick={() => stepFind("next")}
                  />
                  <Button
                    size="small"
                    type="text"
                    icon={<ArrowUp size={14} />}
                    onClick={() => stepFind("previous")}
                  />
                  <Button
                    size="small"
                    type="text"
                    icon={<X size={14} />}
                    onClick={closeSearch}
                  />
                </Space>
              }
              autoFocus
            />
          </div>
        )}

        {scripts.draft !== undefined && (
          <TerminalScriptDraft scripts={scripts} content={scripts.draft} onClose={() => {
            scripts.onDraftChange(undefined);
            focusTerminal();
          }} />
        )}

        <div
          ref={containerRef}
          className="terminal-output"
          onClick={focusTerminal}
          onContextMenu={(event) => void handleContextMenu(event)}
        />
      </section>
    </div>
  );
}
