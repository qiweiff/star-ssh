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
      title={changing ? "修改远端数据目录" : "选择远端数据目录"}
      open
      closable={Boolean(onCancel)}
      maskClosable={changing}
      keyboard={Boolean(onCancel)}
      okText="使用此目录"
      cancelText="取消"
      cancelButtonProps={onCancel ? undefined : { style: { display: "none" } }}
      confirmLoading={saving}
      onOk={() => void submit()}
      onCancel={onCancel}
    >
      <Typography.Paragraph>
        {changing
          ? `将修改服务器 ${connection.host} 上证书、网站、nginx 等持久化数据的存放位置。选空目录会自动迁移现有数据。`
          : `服务器 ${connection.host} 上还没有可用的远端数据目录。请选择持久化数据（证书、网站、nginx 等）的存放位置。`}
      </Typography.Paragraph>
      <div className="data-storage-field">
        <span>远端数据目录</span>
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
        指针固定写在 {info.pointerPath}。空目录会迁入现有数据；已有 StarSSH
        数据的目录会直接使用；含有其他文件的目录不能选用。
      </Typography.Paragraph>
    </Modal>
  );
}
