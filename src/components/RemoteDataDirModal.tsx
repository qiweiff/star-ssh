import { tr } from "../i18n";
import { Alert, Typography } from "antd";
import { useRemoteDataDirForm, type RemoteDataDirFormProps } from "../hooks/useRemoteDataDirForm";
import { RemotePathInput } from "./RemotePathInput";
import { ScopedModal as Modal } from "../utils/tabScopedModal";

type RemoteDataDirModalProps = RemoteDataDirFormProps & {
  mode?: "setup" | "change";
  onCancel?: () => void;
};

export function RemoteDataDirModal({
  connection,
  info,
  mode = "setup",
  onConfigured,
  onCancel,
}: RemoteDataDirModalProps) {
  const changing = mode === "change";
  const { path, changePath, saving, saveError, submit } = useRemoteDataDirForm({ connection, info, onConfigured }, mode);

  return (
    <Modal
      title={changing ? tr("修改远端数据目录") : tr("选择远端数据目录")}
      open
      closable={Boolean(onCancel)}
      maskClosable={changing}
      keyboard={Boolean(onCancel)}
      okText={tr("使用此目录")}
      cancelText={tr("取消")}
      cancelButtonProps={onCancel ? undefined : { style: { display: "none" } }}
      confirmLoading={saving}
      onOk={() => void submit()}
      onCancel={onCancel}
    >
      <Typography.Paragraph>
        {changing
          ? tr("将修改服务器 {0} 上证书、网站、nginx 等持久化数据的存放位置。选空目录会自动迁移现有数据。", connection.host)
          : tr("服务器 {0} 上还没有可用的远端数据目录。请选择持久化数据（证书、网站、nginx 等）的存放位置。", connection.host)}
      </Typography.Paragraph>
      <div className="data-storage-field">
        <span>{tr("远端数据目录")}</span>
        <RemotePathInput
          connection={connection}
          mode="directory"
          value={path}
          disabled={saving}
          onChange={changePath}
        />
      </div>
      {saveError && <Alert type="error" showIcon title={saveError} />}
      <Typography.Paragraph type="secondary" className="data-storage-note">
        {tr("指针固定写在 {0}。空目录会迁入现有数据；已有 StarSSH 数据的目录会直接使用；含有其他文件的目录不能选用。", info.pointerPath)}
      </Typography.Paragraph>
    </Modal>
  );
}
