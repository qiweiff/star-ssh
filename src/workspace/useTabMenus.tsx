import { tr } from "../i18n";
import { useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Button, Dropdown, Input, Space, Typography, type MenuProps } from "antd";

export function useTabMenus() {
  const [tabContextMenu, setTabContextMenu] = useState<{
    x: number;
    y: number;
    menu: MenuProps;
  } | null>(null);
  const [floatingTextInput, setFloatingTextInput] = useState<{
    title: string;
    value: string;
    x: number;
    y: number;
    onSubmit: (value: string) => void;
  } | null>(null);
  function openFloatingTextInput(options: {
    title: string;
    value: string;
    x: number;
    y: number;
    onSubmit: (value: string) => void;
  }) {
    const position = clampFloatingTextInputPosition(options.x, options.y);
    setFloatingTextInput({ ...options, ...position });
  }

  function submitFloatingTextInput() {
    if (!floatingTextInput) {
      return;
    }
    const value = floatingTextInput.value.trim();
    if (!value) {
      return;
    }
    floatingTextInput.onSubmit(value);
    setFloatingTextInput(null);
  }

  function openTabContextMenu(event: MouseEvent<HTMLElement>, menu: MenuProps) {
    event.preventDefault();
    event.stopPropagation();
    setTabContextMenu({
      x: event.clientX,
      y: event.clientY,
      menu: {
        ...menu,
        onClick: (info) => {
          setTabContextMenu(null);
          menu.onClick?.(info);
        },
      },
    });
  }

  function rename(title: string, position: { x: number; y: number }, onSubmit: (value: string) => void) {
    openFloatingTextInput({ title: tr("重命名标签页"), value: title, ...position, onSubmit });
  }
  const overlays = (
    <>
      <Dropdown
        open={Boolean(tabContextMenu)}
        trigger={["contextMenu"]}
        placement="bottomLeft"
        menu={tabContextMenu?.menu}
        onOpenChange={(open) => {
          if (!open) {
            setTabContextMenu(null);
          }
        }}
      >
        <span
          className="context-menu-anchor"
          style={{
            left: tabContextMenu?.x ?? 0,
            top: tabContextMenu?.y ?? 0,
          }}
        />
      </Dropdown>
      {floatingTextInput
        ? createPortal(
            <div
              className="file-action-panel"
              style={{ left: floatingTextInput.x, top: floatingTextInput.y }}
            >
              <Typography.Text strong>{floatingTextInput.title}</Typography.Text>
              <Input
                autoFocus
                size="small"
                maxLength={80}
                value={floatingTextInput.value}
                onChange={(event) =>
                  setFloatingTextInput((current) =>
                    current ? { ...current, value: event.target.value } : current,
                  )
                }
                onPressEnter={submitFloatingTextInput}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setFloatingTextInput(null);
                  }
                }}
              />
              <Space size={6}>
                <Button size="small" onClick={() => setFloatingTextInput(null)}>
                  {tr("取消")}
                </Button>
                <Button size="small" type="primary" onClick={submitFloatingTextInput}>
                  {tr("确定")}
                </Button>
              </Space>
            </div>,
            document.body,
          )
        : null}
    </>
  );
  return { openTabContextMenu, rename, overlays };
}

export type TabMenus = Pick<ReturnType<typeof useTabMenus>, "openTabContextMenu" | "rename">;

function clampFloatingTextInputPosition(x: number, y: number) {
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - 280)),
    y: Math.max(8, Math.min(y, window.innerHeight - 132)),
  };
}
