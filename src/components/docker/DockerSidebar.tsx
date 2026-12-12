import { Boxes, FileStack, HardDrive, Image, LayoutDashboard, Network } from "lucide-react";
import { Typography } from "antd";
import type { ReactNode } from "react";
import type { DockerDashboard } from "../../types";
import type { DockerSection } from "./types";

type DockerSidebarProps = {
  section: DockerSection;
  dashboard: DockerDashboard | null;
  onSelect: (section: DockerSection) => void;
};

const ITEMS: Array<{
  section: DockerSection;
  label: string;
  icon: ReactNode;
  badge: (dashboard: DockerDashboard | null) => string;
}> = [
  {
    section: "overview",
    label: "概览",
    icon: <LayoutDashboard size={16} />,
    badge: (dashboard) => (dashboard ? `${dashboard.containerRunning}/${dashboard.containerTotal}` : "-"),
  },
  {
    section: "containers",
    label: "容器",
    icon: <Boxes size={16} />,
    badge: (dashboard) => String(dashboard?.containerTotal ?? "-"),
  },
  {
    section: "compose",
    label: "编排",
    icon: <FileStack size={16} />,
    badge: (dashboard) => String(dashboard?.composeCount ?? "-"),
  },
  {
    section: "images",
    label: "镜像",
    icon: <Image size={16} />,
    badge: (dashboard) => String(dashboard?.imageCount ?? "-"),
  },
  {
    section: "networks",
    label: "网络",
    icon: <Network size={16} />,
    badge: (dashboard) => String(dashboard?.networkCount ?? "-"),
  },
  {
    section: "volumes",
    label: "卷",
    icon: <HardDrive size={16} />,
    badge: (dashboard) => String(dashboard?.volumeCount ?? "-"),
  },
];

export function DockerSidebar({ section, dashboard, onSelect }: DockerSidebarProps) {
  return (
    <aside className="docker-sidebar">
      <div className="docker-sidebar-title">
        <Typography.Text strong>Docker</Typography.Text>
        <Typography.Text type="secondary">容器 / 编排 / 镜像</Typography.Text>
      </div>
      {ITEMS.map((item) => (
        <button
          key={item.section}
          type="button"
          className="docker-nav-item"
          aria-current={section === item.section ? "page" : undefined}
          onClick={() => onSelect(item.section)}
        >
          {item.icon}
          <span>{item.label}</span>
          <strong>{item.badge(dashboard)}</strong>
        </button>
      ))}
    </aside>
  );
}
