import { tr } from "../i18n";
import { Button, Space, Typography } from "antd";
import { ArrowLeft } from "lucide-react";
import type { ReactNode, Ref } from "react";
import styles from "./WorkspacePage.module.css";

export function WorkspacePage({ header, children, classNames, bodyRef, labelledBy }: {
  header?: ReactNode;
  children?: ReactNode;
  classNames?: { root?: string; header?: string; body?: string };
  bodyRef?: Ref<HTMLDivElement>;
  labelledBy?: string;
}) {
  return (
    <div
      className={[styles.page, classNames?.root].filter(Boolean).join(" ")}
      role={labelledBy ? "region" : undefined}
      aria-labelledby={labelledBy}
    >
      {header && <div className={[styles.header, classNames?.header].filter(Boolean).join(" ")}>{header}</div>}
      {children && <div ref={bodyRef} className={[styles.body, classNames?.body].filter(Boolean).join(" ")}>{children}</div>}
    </div>
  );
}

export function WorkspacePageToolbar({
  title, titleId, subtitle, extra, onBack, backLabel = tr("返回"), backDisabled,
}: {
  title: string;
  titleId?: string;
  subtitle?: string;
  extra?: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  backDisabled?: boolean;
}) {
  return (
    <div className={styles.toolbar}>
      <div className={styles.title}>
        {onBack && (
          <Button size="small" type="text" icon={<ArrowLeft size={14} />} onClick={onBack} disabled={backDisabled}>
            {backLabel}
          </Button>
        )}
        <div className={styles.titleText}>
          <Typography.Text strong id={titleId} ellipsis={{ tooltip: title }}>{title}</Typography.Text>
          {subtitle && <Typography.Text type="secondary">{subtitle}</Typography.Text>}
        </div>
      </div>
      <Space size={6} wrap>{extra}</Space>
    </div>
  );
}
