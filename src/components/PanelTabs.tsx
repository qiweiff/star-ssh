import { Tabs, type TabsProps } from "antd";
import styles from "./PanelTabs.module.css";

type PanelTabsProps = Pick<TabsProps, "activeKey" | "onChange" | "items"> & {
  insetHeader?: boolean;
};

export function PanelTabs({ insetHeader, ...props }: PanelTabsProps) {
  return (
    <Tabs
      {...props}
      size="small"
      tabBarGutter={8}
      className={insetHeader ? `${styles.tabs} ${styles.inset}` : styles.tabs}
      classNames={{ header: styles.header, item: styles.item }}
    />
  );
}
