import { tr } from "../i18n";
import { App, Button, Checkbox, Descriptions, Input, Popover, Select, Tabs, Tooltip, Typography } from "antd";
import type { InputRef } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { usePanelData } from "../hooks/usePanelData";
import type { ConnectionPayload, RemoteFileEntry } from "../types";
import { connectionStorageKey } from "../utils/appStorage";
import { fileWriteErrorMessage } from "../utils/remoteFileActions";
import { filePropertiesPopoverLayout } from "../utils/remoteFileTree";
import { formatRemoteFileSize, formatRemoteFileTime } from "../utils/remoteFiles";
import { useWorkspaceActive } from "../utils/workspaceActivity";
import { PanelDataError, PanelLoading } from "./PanelData";

type PropertiesTab = "general" | "permissions";
type AnchorPoint = { x: number; y: number };
type PropertiesTarget = { file: RemoteFileEntry; tab: PropertiesTab; point: AnchorPoint; connectionKey: string };
type RemoteFilePermissions = {
  permissions: string;
  ownerUid: number | null;
  owners: { uid: number; name: string }[];
};

export function useRemoteFileProperties(connection: ConnectionPayload | undefined, onChanged: () => void) {
  const [target, setTarget] = useState<PropertiesTarget>();
  const active = useWorkspaceActive();
  const connectionKey = connection && connectionStorageKey("file-properties", connection);

  useEffect(() => {
    if (target && (!active || target.connectionKey !== connectionKey)) setTarget(undefined);
  }, [target, active, connectionKey]);

  function openProperties(file: RemoteFileEntry, point: AnchorPoint, tab: PropertiesTab = "general") {
    if (connectionKey) setTarget({ file, tab, point, connectionKey });
  }

  const propertiesPopover = active && target && connection && target.connectionKey === connectionKey && (
    <RemoteFileProperties
      key={target.file.path}
      target={target}
      connection={connection}
      onClose={() => setTarget((current) => current === target ? undefined : current)}
      onChanged={onChanged}
    />
  );
  return { openProperties, propertiesPopover };
}

type PropertiesProps = {
  target: PropertiesTarget;
  connection: ConnectionPayload;
  onClose: () => void;
  onChanged: () => void;
};

const fileKinds = { get file() { return tr("文件"); }, get directory() { return tr("文件夹"); }, get symlink() { return tr("符号链接"); }, get other() { return tr("其他"); } };

function subscribeToViewportResize(onResize: () => void) {
  window.addEventListener("resize", onResize);
  return () => window.removeEventListener("resize", onResize);
}

function RemoteFileProperties({ target: { file, tab, point }, connection, onClose, onChanged }: PropertiesProps) {
  const headingId = useId();
  const viewportHeight = useSyncExternalStore(subscribeToViewportResize, () => document.documentElement.clientHeight);
  const { anchorY, placement, maxHeight } = filePropertiesPopoverLayout(point.y, viewportHeight);
  const general = <Descriptions size="small" column={1} items={[
    { key: "name", label: tr("名称"), children: file.name },
    { key: "path", label: tr("路径"), children: file.path },
    { key: "kind", label: tr("类型"), children: fileKinds[file.kind] },
    { key: "size", label: tr("大小"), children: file.kind === "directory" ? "—" : formatRemoteFileSize(file.size) },
    { key: "permissions", label: tr("权限"), children: file.permissions },
    { key: "modified", label: tr("修改时间"), children: formatRemoteFileTime(file.modifiedAt) || "—" },
  ]} />;
  return createPortal(
    <Popover
      open
      trigger="click"
      placement={placement}
      align={{ overflow: { shiftX: true, adjustY: false } }}
      classNames={{ root: "file-properties-popover", container: "file-properties-container" }}
      styles={{ container: { maxHeight } }}
      onOpenChange={(open) => { if (!open) onClose(); }}
      content={
        <section aria-labelledby={headingId}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              onClose();
            }
          }}
        >
          <header className="file-properties-heading">
            <Typography.Text id={headingId} strong ellipsis={{ tooltip: file.path }}>{file.name} {tr("· 文件属性")}</Typography.Text>
            <Tooltip title={tr("关闭")}>
              <Button type="text" size="small" icon={<X size={14} />} aria-label={tr("关闭文件属性")} onClick={onClose} />
            </Tooltip>
          </header>
          <Tabs size="small" defaultActiveKey={tab} items={[
            { key: "general", label: tr("常规"), children: general },
            {
              key: "permissions", label: tr("权限"),
              children: <FilePermissionsForm connection={connection} file={file} onClose={onClose} onChanged={onChanged} />,
            },
          ]} />
        </section>
      }
    >
      <span
        className="file-context-anchor"
        style={{ left: `clamp(0px, ${point.x}px, 100vw - 1px)`, top: anchorY }}
        aria-hidden
      />
    </Popover>,
    document.body,
  );
}

const permissionClasses = [{ get label() { return tr("所有者"); }, shift: 6 }, { get label() { return tr("用户组"); }, shift: 3 }, { get label() { return tr("公共"); }, shift: 0 }];
const permissionBits = [{ get label() { return tr("读取"); }, bit: 4 }, { get label() { return tr("写入"); }, bit: 2 }, { get label() { return tr("执行"); }, bit: 1 }];

type PermissionsFormProps = Omit<PropertiesProps, "target"> & {
  file: RemoteFileEntry;
};

function FilePermissionsForm({ connection, file, onClose, onChanged }: PermissionsFormProps) {
  const { message } = App.useApp();
  const id = useId();
  const modeInput = useRef<InputRef>(null);
  const details = usePanelData(connection, () =>
    invoke<RemoteFilePermissions>("file_permissions", { request: { connection, path: file.path } }),
  );
  const [editedMode, setEditedMode] = useState<string>();
  const [editedOwner, setEditedOwner] = useState<number>();
  const [recursive, setRecursive] = useState(false);
  const [saving, setSaving] = useState(false);

  useLayoutEffect(() => {
    if (details.loaded) modeInput.current?.focus({ preventScroll: true });
  }, [details.loaded]);

  if (details.error) {
    return <PanelDataError title={details.stopped ? tr("已停止等待") : tr("无法读取权限")} loaded={false}
      stopped={details.stopped} error={details.stopped ? undefined : details.error} onRetry={() => void details.refresh()} />;
  }
  const info = details.data;
  if (!info) return <PanelLoading label={tr("正在读取文件权限")} startedAt={details.startedAt} stopWaiting={details.stopWaiting} />;

  const value = editedMode ?? info.permissions;
  const valid = /^[0-7]{1,4}$/.test(value);
  const mode = Number.parseInt(valid ? value : info.permissions, 8);
  const owner = editedOwner ?? info.ownerUid;
  const owners = info.owners.map(({ uid, name }) => ({ value: uid, label: `${name} (${uid})` }));
  if (info.ownerUid !== null && !owners.some((option) => option.value === info.ownerUid)) {
    owners.unshift({ value: info.ownerUid, label: `UID ${info.ownerUid}` });
  }
  const ownerChanged = owner !== info.ownerUid;
  const canApply = valid && (mode !== Number.parseInt(info.permissions, 8) || ownerChanged || recursive);

  async function apply(event: FormEvent) {
    event.preventDefault();
    if (!canApply || saving) return;
    setSaving(true);
    try {
      await invoke("file_chmod", {
        request: { connection, path: file.path, permissions: value, ownerUid: ownerChanged ? owner : undefined, recursive },
      });
      message.success(tr("权限已更新"));
      onClose();
    } catch (cause) {
      message.error(fileWriteErrorMessage(cause));
    } finally {
      setSaving(false);
      onChanged();
    }
  }

  return (
    <form className="file-permissions" onSubmit={apply}>
      {file.kind === "symlink" && <Typography.Text type="secondary">{tr("此处编辑符号链接目标的权限。")}</Typography.Text>}
      <div className="file-permissions-groups">
        {permissionClasses.map(({ label, shift }) => (
          <fieldset key={shift} disabled={saving}>
            <legend>{label}</legend>
            {permissionBits.map(({ label: right, bit }) => {
              const mask = bit << shift;
              return (
                <Checkbox key={bit} disabled={!valid || saving} checked={Boolean(mode & mask)}
                  onChange={(event) => {
                    const next = event.target.checked ? mode | mask : mode & ~mask;
                    setEditedMode(next.toString(8).padStart(Math.max(3, value.length), "0"));
                  }}
                >{right}</Checkbox>
              );
            })}
          </fieldset>
        ))}
      </div>
      <div className="file-permissions-controls">
        <div className="file-permissions-field">
          <label htmlFor={id + "-mode"}>{tr("八进制权限")}</label>
          <Input ref={modeInput} id={id + "-mode"} value={value} disabled={saving} inputMode="numeric"
            status={valid ? undefined : "error"} aria-invalid={!valid} aria-describedby={!valid ? id + "-error" : undefined}
            onChange={(event) => setEditedMode(event.target.value)} />
        </div>
        <div className="file-permissions-field">
          <label htmlFor={id + "-owner"}>{tr("所有者")}</label>
          <Select id={id + "-owner"} value={owner} options={owners} placeholder={tr("未知")}
            showSearch={{ optionFilterProp: "label" }} disabled={saving || info.ownerUid === null}
            onChange={setEditedOwner} />
        </div>
        {file.kind === "directory" && (
          <Checkbox disabled={saving} checked={recursive} onChange={(event) => setRecursive(event.target.checked)}>
            {tr("应用到子目录和文件")}
          </Checkbox>
        )}
        <Button type="primary" htmlType="submit" aria-label={tr("应用权限")} aria-busy={saving} loading={saving} disabled={!canApply}>
          {tr("应用")}
        </Button>
      </div>
      {!valid && <Typography.Text id={id + "-error"} type="danger">{tr("请输入最多四位的八进制数，例如 755 或 4755。")}</Typography.Text>}
    </form>
  );
}
