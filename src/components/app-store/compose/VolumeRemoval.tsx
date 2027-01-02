import { tr } from "../../../i18n";
import { useId, useRef, useState } from "react";
import { Alert, Button, Input, Typography } from "antd";
import { Trash2 } from "lucide-react";
import { ScopedModal } from "../../../utils/tabScopedModal";
import type { StoreApp } from "../store";
import { syncId } from "./model";
import styles from "../AppStorePanel.module.css";
import css from "./Compose.module.css";

type Props = {
  app: StoreApp;
  server: string;
  volume: string;
  recordOnly: boolean;
  disabled: boolean;
  remove: (confirmation: string) => Promise<void>;
};

export function VolumeRemoval({ app, server, volume, recordOnly, disabled, remove }: Props) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<string>();
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const inputId = useId();
  const action = recordOnly ? tr("清理记录") : tr("删除数据卷");
  const confirming = confirmation !== undefined;
  const locked = disabled || pending || (confirming && confirmation !== volume);
  const impact = app.compose?.database
    ? tr("独立备份文件、数据库配置和管理员密码会保留。")
    : app.id === syncId ? tr("该服务的所有账号和同步数据都将被删除。") : tr("卷外的文件和网站配置会保留。");

  async function proceed() {
    if (locked || submitting.current || !open) return;
    if (!confirming) return setConfirmation("");
    submitting.current = true;
    setPending(true);
    try {
      await remove(confirmation);
    } finally {
      setOpen(false);
      setPending(false);
      submitting.current = false;
    }
  }

  return <>
    <Button danger type="text" icon={<Trash2 size={15} />} disabled={disabled} onClick={() => {
      setConfirmation(recordOnly ? "" : undefined);
      setOpen(true);
    }}>{action}</Button>
    <ScopedModal open={open} title={recordOnly ? tr("清理数据卷保留记录") : confirming ? tr("确认永久删除数据卷") : tr("删除数据卷")}
      onCancel={() => { if (!pending) setOpen(false); }} cancelText={tr("取消")} cancelButtonProps={{ disabled: pending }}
      onOk={() => void proceed()} okText={recordOnly ? tr("确认清理") : confirming ? tr("永久删除") : tr("下一步")}
      okButtonProps={{ danger: confirming, disabled: locked }} confirmLoading={pending}
      mask={{ closable: false }} keyboard={!pending} closable={!pending}>
      <div className={styles.dialog}>
        <Alert showIcon type={recordOnly || !confirming ? "warning" : "error"}
          title={recordOnly ? tr("Docker 中未找到该数据卷") : tr("卷内所有数据将被永久删除，无法撤销")}
          description={recordOnly ? tr("请先核对服务器和 Docker 环境。此操作只清理保留记录，重新安装将创建空卷。")
            : tr("{0}重新安装将使用空卷，请先备份重要数据。", impact)} />
        <div className={css.recipe}>
          <dl className={css.facts}>
            <dt>{tr("服务器")}</dt><dd>{server}</dd>
            <dt>{tr("应用")}</dt><dd>{app.name}</dd>
            <dt>{tr("数据卷")}</dt><dd><Typography.Text className={styles.code} copyable>{volume}</Typography.Text></dd>
          </dl>
        </div>
        {confirming && <div className={css.field}>
          <label htmlFor={inputId}>{tr("请输入上方完整的数据卷名称以确认")}</label>
          <Input id={inputId} disabled={pending} autoComplete="off" spellCheck={false}
            placeholder={tr("数据卷名称")} value={confirmation} onChange={e => setConfirmation(e.target.value)} />
        </div>}
      </div>
    </ScopedModal>
  </>;
}
