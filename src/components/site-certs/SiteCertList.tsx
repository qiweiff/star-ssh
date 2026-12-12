import { Empty, Table, Tooltip, Typography, type TableProps } from "antd";
import type { CSSProperties, ReactNode } from "react";
import styles from "./SiteCertList.module.css";

type SiteCertListProps<RecordType extends object> = Pick<TableProps<RecordType>, "rowKey" | "dataSource"> & {
  title: string;
  toolbar: ReactNode;
  columns: NonNullable<TableProps<RecordType>["columns"]>;
  actions: (record: RecordType) => ReactNode;
  actionWidth: number;
  emptyText: string;
};

export function SiteCertList<RecordType extends object>({
  title, toolbar, columns, actions, actionWidth, emptyText, ...tableProps
}: SiteCertListProps<RecordType>) {
  return (
    <div className={styles.list} style={{ "--site-cert-list-columns": columns.length } as CSSProperties}>
      <div className={styles.toolbar}>
        <Typography.Text strong>{title}</Typography.Text>
        <div className={styles.actions}>{toolbar}</div>
      </div>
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
            title: "操作",
            key: "actions",
            className: styles.actionCell,
            width: actionWidth,
            render: (_, record) => <div className={styles.actions}>{actions(record)}</div>,
          },
        ]}
      />
    </div>
  );
}

export function SiteCertListText({ children }: { children: string }) {
  return <Tooltip title={children}><span className={styles.ellipsis}>{children}</span></Tooltip>;
}
