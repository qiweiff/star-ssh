import { tr } from "../../i18n";
import { Button, type ModalProps } from "antd";
import { ScopedModal } from "../../utils/tabScopedModal";
import { InstallProgress, type useAppInstaller } from "../InstallProgress";
import styles from "./AppStorePanel.module.css";

type Props = ModalProps & {
  installer: ReturnType<typeof useAppInstaller>;
  version?: string;
  onMinimize?: () => void;
};

export function InstallDialog({ installer, version, onMinimize, children, ...props }: Props) {
  const { busy } = installer;
  return (
    <ScopedModal {...props}
      closable={!busy} mask={{ closable: !busy }} keyboard={!busy}
      cancelButtonProps={{ disabled: busy }} confirmLoading={busy}
      footer={busy && onMinimize ? <Button onClick={onMinimize}>{tr("收起")}</Button> : undefined}>
      {children}
      {installer.progress && <div className={styles.dialogProgress}>
        <InstallProgress step={installer.progress} version={version} />
      </div>}
    </ScopedModal>
  );
}
