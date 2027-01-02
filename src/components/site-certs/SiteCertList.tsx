import { tr } from "../../i18n";
import { Empty, Table, Tooltip, Typography, type TableProps } from "antd";
import type { CSSProperties, ReactNode } from "react";
import { PanelData } from "../PanelData";
import type { PanelDataStatus } from "../../hooks/usePanelData";
import styles from "./SiteCertList.module.css";

type SiteCertListProps<RecordType extends object> = Pick<TableProps<RecordType>, "rowKey" | "dataSource"> & {
  title: string;
  toolbar: ReactNode;
  columns: NonNullable<TableProps<RecordType>["columns"]>;
  actions: (record: RecordType) => ReactNode;
  actionWidth: number;
  emptyText: string;
  state?: PanelDataStatus;
};

export function SiteCertList<RecordType extends object>({
  title, toolbar, columns, actions, actionWidth, emptyText, state, ...tableProps
}: SiteCertListProps<RecordType>) {
  const table = (
    <Table<RecordType>
      {...tableProps}
      className={styles.table}
      classNames={{ header: { row: styles.headerRow } }}
      rowClassName={styles.recordRow}
      size="small"
      tableLayout="fixed"
      pagination={false}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyText} /> }}
      columns={[
        ...columns,
        {
          title: tr("操作"),
          key: "actions",
          className: styles.actionCell,
          width: actionWidth,
          render: (_, record) => <div className={styles.actions}>{actions(record)}</div>,
        },
      ]}
    />
  );
  return (
    <div className={styles.list} style={{ "--site-cert-list-columns": columns.length } as CSSProperties}>
      <div className={styles.toolbar}>
        <Typography.Text strong>{title}</Typography.Text>
        <div className={styles.actions}>{toolbar}</div>
      </div>
      {state
        ? <PanelData state={state} label={tr("正在读取{0}", title)} skeletonColumns={columns}>{table}</PanelData>
        : table}
    </div>
  );
}

export function SiteCertListText({ children }: { children: string }) {
  return <Tooltip title={children}><span className={styles.ellipsis}>{children}</span></Tooltip>;
}
