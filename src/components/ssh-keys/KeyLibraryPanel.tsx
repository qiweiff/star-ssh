import { tr } from "../../i18n";
import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { SkeletonBar } from "../Loading";
import { Alert, App, Button, Input, Typography } from "antd";
import { ChevronRight, Download, KeyRound, LockKeyhole, LockKeyholeOpen, Plus, Server, Trash2 } from "lucide-react";
import { usePanelData } from "../../hooks/usePanelData";
import { appErrorMessage, errorText } from "../../utils/errors";
import { ScopedModal } from "../../utils/tabScopedModal";
import { SettingsPage } from "../connection-manager/SettingsLayout";
import { PanelData, PanelEmpty } from "../PanelData";
import { useKeyLibrary } from "./KeyLibraryContext";
import { GrantBadge, KeyDetails, KeyFingerprint, KeyWarning, MoreKeys } from "./KeyParts";
import { grantStatus, type AuthorizedKeys, type KeyTarget, type LocalKey } from "./keys";
import styles from "./Keys.module.css";

type KeyDialog = { kind: "generate" } | { kind: "details" | "choose" | "delete"; item: LocalKey };

export function KeyLibraryPanel({ active }: { active: boolean }) {
  const { local, getTargets, selectTarget } = useKeyLibrary(active);
  const { message } = App.useApp();
  const [dialog, setDialog] = useState<KeyDialog>();
  const [busy, setBusy] = useState(false);
  const [rawError, setError] = useState<string>();
  const error = rawError && appErrorMessage(rawError);
  const keys = local.data?.keys ?? [];
  const targets = dialog?.kind === "choose" ? getTargets() : [];

  function show(next?: KeyDialog) {
    setError(undefined);
    setDialog(next);
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      show();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function generate(name: string, passphrase: string) {
    return run(async () => {
      await invoke("ssh_management_generate_key", { name, passphrase });
      await local.refresh();
      message.success(tr("密钥对已保存到本机"));
    });
  }

  function exportKey(item: LocalKey, publicKey: boolean) {
    void run(async () => {
      const name = item.name.replace(/[^a-z\d_-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 42);
      const path = await save({
        title: publicKey ? tr("导出 SSH 公钥") : tr("导出 SSH 私钥"),
        defaultPath: `id_ed25519${name ? `_${name}` : ""}${publicKey ? ".pub" : ""}`,
      });
      if (!path) return;
      await invoke("ssh_management_export_key", { id: item.id, path, public: publicKey });
      message.success(publicKey ? tr("已导出公钥") : tr("已导出私钥"));
    });
  }

  function remove(item: LocalKey) {
    void run(async () => {
      await invoke("ssh_management_delete_key", { id: item.id });
      await local.refresh();
      message.success(tr("已从本机密钥库删除，服务器授权保留"));
    });
  }

  const item = dialog && dialog.kind !== "generate" ? dialog.item : undefined;
  const deleting = dialog?.kind === "delete";
  const disabled = busy || local.loading || !!local.error;

  return (
    <SettingsPage section="keys" actions={
      <Button type="primary" icon={<Plus size={16} />} disabled={busy} onClick={() => show({ kind: "generate" })}>{tr("生成密钥对")}</Button>
    }>
      <KeyWarning unreadable={local.data?.unreadable} />
      <PanelData state={local} label={tr("正在读取密钥库")} layout="table" empty={keys.length ? undefined : tr("暂无本机密钥对，生成后即可授权到已连接的服务器。")}>
        <div className={styles.library} role="table" aria-label={tr("本机密钥对")}>
          <div className={styles.columns} role="row">
            {[tr("密钥名称"), tr("公钥指纹"), tr("私钥口令"), tr("操作")].map((label) => <span key={label} role="columnheader">{label}</span>)}
          </div>
          {keys.map((key) => {
            const Lock = key.encrypted ? LockKeyhole : LockKeyholeOpen;
            return (
              <div key={key.id} className={styles.localRow} role="row">
                <div className={styles.identity} role="cell">
                  <span className={styles.keyIcon}><KeyRound size={16} /></span>
                  <div className={styles.label}>
                    <Typography.Text strong ellipsis={{ tooltip: key.name }}>{key.name}</Typography.Text>
                    <span>Ed25519</span>
                  </div>
                </div>
                <div role="cell"><KeyFingerprint value={key.fingerprint} /></div>
                <div className={styles.lock} role="cell">
                  <Lock size={14} />{key.encrypted ? tr("已设置") : tr("未设置")}
                </div>
                <div className={styles.actions} role="cell">
                  <Button type="link" size="small" disabled={disabled} onClick={() => show({ kind: "choose", item: key })}>
                    {tr("授权到服务器")}
                  </Button>
                  <MoreKeys name={key.name} disabled={disabled} onClick={() => show({ kind: "details", item: key })} />
                </div>
              </div>
            );
          })}
        </div>
      </PanelData>
      {dialog?.kind === "generate" && (
        <GenerateKeyDialog busy={busy} error={error} onCancel={() => show()} onSubmit={generate} />
      )}
      {item && (
        <ScopedModal
          open width={dialog?.kind === "choose" ? 460 : 520}
          title={deleting ? tr("删除本地密钥") : dialog?.kind === "choose" ? tr("授权到服务器") : tr("本地密钥详情")}
          onCancel={() => show()} onOk={() => remove(item)} okText={tr("删除本地密钥")}
          footer={deleting ? undefined : null} okButtonProps={{ danger: true, disabled: !!local.error }}
          confirmLoading={busy} cancelButtonProps={{ disabled: busy }} closable={!busy} keyboard={!busy} mask={{ closable: !busy }}
        >
          <div className={styles.fields}>
            {error && <Alert showIcon type="error" title={error} />}
            {dialog?.kind === "choose" ? (
              <>
                <Typography.Text>{tr("为「{0}」选择已连接的服务器", item.name)}</Typography.Text>
                {targets.length ? targets.map((target) => (
                  <ServerChoice key={target.sessionId} target={target} fingerprint={item.fingerprint} active={active}
                    onSelect={() => { show(); selectTarget(target, item); }} />
                )) : <PanelEmpty>{tr("请先连接需要授权的服务器")}</PanelEmpty>}
              </>
            ) : (
              <>
                <KeyDetails name={item.name} fingerprint={item.fingerprint} />
                {deleting ? (
                  <Alert type="warning" showIcon title={tr("删除后将无法从密钥库找回私钥，请先备份。")}
                    description={tr("已授权的远端公钥和已保存在连接中的私钥副本都会保留。")} />
                ) : (
                  <div className={styles.menu}>
                    <Button type="text" icon={<Server size={16} />} disabled={busy} onClick={() => show({ kind: "choose", item })}>{tr("授权到服务器")}</Button>
                    <Button type="text" icon={<Download size={16} />} disabled={busy} onClick={() => exportKey(item, true)}>{tr("下载公钥")}</Button>
                    <Button type="text" icon={<Download size={16} />} disabled={busy} onClick={() => exportKey(item, false)}>{tr("下载私钥")}</Button>
                    <Button type="text" danger icon={<Trash2 size={16} />} disabled={busy} onClick={() => show({ kind: "delete", item })}>{tr("删除本地密钥")}</Button>
                  </div>
                )}
              </>
            )}
          </div>
        </ScopedModal>
      )}
    </SettingsPage>
  );
}

function ServerChoice({ target, active, fingerprint, onSelect }: {
  target: KeyTarget;
  active: boolean;
  fingerprint: string;
  onSelect: () => void;
}) {
  const { connection, sessionId } = target;
  const read = useCallback(() => invoke<AuthorizedKeys>("ssh_management_authorized_keys", { connection }), [connection]);
  const remote = usePanelData(active ? sessionId : undefined, read);
  const matches = remote.data?.keys.filter((key) => key.fingerprint === fingerprint) ?? [];
  return (
    <button type="button" className={styles.target} onClick={onSelect}>
      <span className={styles.label}>
        <strong>{target.title}</strong>
        <span>{connection.username}@{connection.host}:{connection.port}</span>
      </span>
      {remote.loading && !remote.loaded ? <SkeletonBar width={48} /> : <GrantBadge status={grantStatus(matches, remote.data)} />}
      <ChevronRight size={16} />
    </button>
  );
}

function GenerateKeyDialog({
  busy, error, onCancel, onSubmit,
}: { busy: boolean; error?: string; onCancel: () => void; onSubmit: (name: string, passphrase: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [repeat, setRepeat] = useState("");
  return (
    <ScopedModal
      open title={tr("生成 Ed25519 密钥对")} okText={tr("生成")} confirmLoading={busy}
      okButtonProps={{ disabled: !name.trim() || (!!passphrase && passphrase !== repeat) }}
      cancelButtonProps={{ disabled: busy }} closable={!busy} mask={{ closable: !busy }} keyboard={!busy}
      onCancel={onCancel} onOk={() => void onSubmit(name.trim(), passphrase)}
    >
      <div className={styles.fields}>
        {error && <Alert type="error" showIcon title={error} />}
        <label>{tr("密钥名称")}<Input autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} maxLength={60} autoFocus /></label>
        <label>{tr("私钥口令（可选）")}<Input.Password value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="new-password" /></label>
        {passphrase && <label>{tr("确认私钥口令")}<Input.Password value={repeat} onChange={(event) => setRepeat(event.target.value)} autoComplete="new-password" /></label>}
        <Typography.Text type="secondary">{tr("授权时只发送公钥。建议设置口令，未设置口令的私钥将以明文保存在本机。")}</Typography.Text>
      </div>
    </ScopedModal>
  );
}
