import { listSeparator, tr, trNode } from "../../i18n";
import { Button, Collapse, Dropdown, Popconfirm, Space, Tooltip, Typography } from "antd";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  ClipboardPenLine,
  Download,
  Folder,
  FolderOpen,
  GripVertical,
  Pencil,
  Plug,
  Server,
  SquareTerminal,
  Trash2,
} from "lucide-react";
import type { ConnectionGroup, SavedConnection } from "../../types";
import { connectionGroupLabel, connectionGroupNames, formatConnectionTarget, formatTimestamp } from "../../utils/connections";

export type GroupDropTarget = {
  name: string;
  above: boolean;
};

export type ConnectionDropTarget = {
  sourceGroup: string;
  keepSource: boolean;
  group: string;
  anchorId?: string;
  above: boolean;
};

function DragHandle({ onMouseDown, hint = tr("拖动排序") }: { onMouseDown: React.MouseEventHandler<HTMLSpanElement>; hint?: string }) {
  return (
    <Tooltip title={hint}>
      <span
        className="saved-drag-handle"
        onClick={(event) => event.stopPropagation()}
        onMouseDown={onMouseDown}
      >
        <GripVertical size={13} aria-hidden="true" />
      </span>
    </Tooltip>
  );
}

function DisclosureIcon({ expanded }: { expanded: boolean }) {
  const Icon = expanded ? ChevronDown : ChevronRight;
  return <Icon size={14} className="saved-disclosure-icon" aria-hidden="true" />;
}

type SavedGroupPanelProps = {
  group: ConnectionGroup & { totalCount?: number };
  renderConnection: (connection: SavedConnection, group: string) => React.ReactNode;
  expanded: boolean;
  dropTarget?: ConnectionDropTarget;
  groupDragName?: string;
  groupDropTarget?: GroupDropTarget;
  onToggle: () => void;
  onManageGroupMcp: (groupName: string) => void;
  onGroupDragMouseDown?: (e: React.MouseEvent<HTMLElement>, groupName: string) => void;
  onDeleteGroup: (groupName: string) => void;
  onRenameGroup: (groupName: string) => void;
  saving: boolean;
};

export function SavedGroupPanel({
  group,
  renderConnection,
  expanded,
  dropTarget,
  groupDragName,
  groupDropTarget,
  onToggle,
  onManageGroupMcp,
  onGroupDragMouseDown,
  onDeleteGroup,
  onRenameGroup,
  saving,
}: SavedGroupPanelProps) {
  const isDropTarget = dropTarget?.group === group.name && dropTarget.anchorId === undefined;
  const isEmpty = group.connections.length === 0;
  const isNamedGroup = group.name !== "";
  const manageMcp = () => onManageGroupMcp(group.name);
  const rename = () => onRenameGroup(group.name);
  const isGroupDragging = groupDragName === group.name;
  const isGroupDropAbove = groupDropTarget?.name === group.name && groupDropTarget.above;
  const isGroupDropBelow = groupDropTarget?.name === group.name && !groupDropTarget.above;

  return (
    <div
      data-saved-group={group.name}
      className={[
        "saved-group",
        isGroupDropAbove && "group-drop-above",
        isGroupDropBelow && "group-drop-below",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <Dropdown
        trigger={["contextMenu"]}
        menu={{
          items: [
            {
              key: "mcp",
              label: tr("MCP 连接 ID"),
              icon: <Bot size={14} />,
              disabled: saving,
              onClick: manageMcp,
            },
            {
              key: "rename",
              label: tr("重命名"),
              icon: <Pencil size={14} />,
              disabled: !isNamedGroup || saving,
              onClick: rename,
            },
          ],
        }}
      >
        <div
          className={[
            "saved-group-header",
            isDropTarget && "drop-highlight",
            isGroupDragging && "is-dragging",
          ]
            .filter(Boolean)
            .join(" ")}
          data-group-name={group.name}
        >
          {onGroupDragMouseDown && <DragHandle onMouseDown={(event) => onGroupDragMouseDown(event, group.name)} />}
          <button type="button" className="saved-group-toggle" aria-expanded={expanded} onClick={onToggle}>
            <DisclosureIcon expanded={expanded} />
            {expanded ? (
              <FolderOpen size={15} className="group-icon" />
            ) : (
              <Folder size={15} className="group-icon" />
            )}
            <Typography.Text strong className="group-label" ellipsis={{ tooltip: group.label }}>
              {group.label}
            </Typography.Text>
            <Typography.Text type="secondary" className="group-count">
              {group.totalCount ? `${group.connections.length} / ${group.totalCount}` : group.connections.length}
            </Typography.Text>
          </button>
          <Tooltip title={group.totalCount === undefined ? tr("管理分组 MCP 连接 ID") : tr("MCP 授权适用于整个分组，包括未显示的连接")}>
            <Button
              size="small"
              type="text"
              icon={<Bot size={14} />}
              aria-label={tr("管理分组 {0} 的 MCP 连接 ID", group.label)}
              disabled={saving}
              onClick={manageMcp}
            >
              MCP
            </Button>
          </Tooltip>
          {isNamedGroup && (
            <Button
              size="small"
              type="text"
              icon={<Pencil size={13} />}
              aria-label={tr("重命名分组 {0}", group.label)}
              disabled={saving}
              onClick={rename}
            >
              {tr("重命名")}
            </Button>
          )}
          {isEmpty && isNamedGroup && (
            <Popconfirm
              title={tr("删除分组")}
              description={tr("删除空分组「{0}」后，该分组的 MCP 连接 ID 将失效。", group.label)}
              okText={tr("删除")}
              cancelText={tr("取消")}
              onConfirm={() => onDeleteGroup(group.name)}
            >
              <Tooltip title={tr("删除空分组")}>
                <Button
                  size="small"
                  type="text"
                  danger
                  disabled={saving}
                  icon={<Trash2 size={14} />}
                  aria-label={tr("删除分组")}
                />
              </Tooltip>
            </Popconfirm>
          )}
        </div>
      </Dropdown>
      {expanded && (
        <div className="saved-group-items">
          {isEmpty && <div className="saved-group-empty">{tr("暂无连接")}</div>}
          {group.connections.map((conn) => renderConnection(conn, group.name))}
        </div>
      )}
    </div>
  );
}

/* ===================================================================
 * SavedConnectionRow — draggable connection item
 * =================================================================== */

type SavedConnectionRowProps = {
  connection: SavedConnection;
  fingerprint: React.ReactNode;
  groupName: string;
  dragId?: string;
  dropTarget?: ConnectionDropTarget;
  onConnect: () => void;
  onEdit: () => void;
  onManageMcp: () => void;
  onDelete: () => void;
  onExport: () => void;
  onDragMouseDown?: (e: React.MouseEvent<HTMLElement>, connId: string, groupName: string) => void;
};

export function SavedConnectionRow({
  connection,
  fingerprint,
  groupName,
  dragId,
  dropTarget,
  onConnect,
  onEdit,
  onManageMcp,
  onDelete,
  onExport,
  onDragMouseDown,
}: SavedConnectionRowProps) {
  const groups = connectionGroupNames(connection);
  const groupSummary = groups.map(connectionGroupLabel).join(listSeparator());
  const isDragging = dragId === connection.id;
  const isDropAbove = dropTarget?.anchorId === connection.id && dropTarget.above;
  const isDropBelow = dropTarget?.anchorId === connection.id && !dropTarget.above;

  const row = (
    <div
      className={`saved-connection-row${isDragging ? " is-dragging" : ""}${isDropAbove ? " drop-above" : ""}${isDropBelow ? " drop-below" : ""}`}
      data-conn-id={connection.id}
    >
      <Collapse
        ghost
        className="saved-conn-collapse"
        expandIcon={({ isActive }) => (
          <span className="saved-conn-controls">
            {onDragMouseDown && (
              <DragHandle
                hint={tr("拖动排序或移至其他分组，按住 Ctrl 拖动可同时加入另一组")}
                onMouseDown={(event) => onDragMouseDown(event, connection.id, groupName)}
              />
            )}
            <DisclosureIcon expanded={Boolean(isActive)} />
          </span>
        )}
        items={[
          {
            key: connection.id,
            label: (
              <div className="saved-conn-summary">
                <div className="saved-conn-name">
                  <span className="saved-conn-icon"><Server size={16} /></span>
                  <div className="saved-conn-identity">
                    <Typography.Text strong ellipsis={{ tooltip: connection.name }}>{connection.name}</Typography.Text>
                    {groups.length > 1 && (
                      <Typography.Text type="secondary" ellipsis={{ tooltip: groupSummary }}>{groupSummary}</Typography.Text>
                    )}
                  </div>
                </div>
                <Typography.Text className="saved-conn-address" ellipsis={{ tooltip: `${connection.host}:${connection.port}` }}>
                  {connection.host}<span>:{connection.port}</span>
                </Typography.Text>
                <Typography.Text className="saved-conn-user" ellipsis={{ tooltip: connection.username }}>
                  {connection.username}
                </Typography.Text>
                <Typography.Text className="saved-conn-target" type="secondary" ellipsis={{ tooltip: formatConnectionTarget(connection) }}>
                  {formatConnectionTarget(connection)}
                </Typography.Text>
              </div>
            ),
            extra: (
              <div className="saved-conn-actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                <div>{fingerprint}</div>
                <Space size={4}>
                  <Tooltip title={tr("连接")}>
                    <Button
                      size="small"
                      type="link"
                      aria-label={tr("连接")}
                      icon={<SquareTerminal size={15} />}
                      onClick={onConnect}
                    ><span className="saved-connect-label">{tr("连接")}</span></Button>
                  </Tooltip>
                  <Tooltip title={tr("MCP 连接 ID")}>
                    <Button
                      size="small"
                      type="text"
                      aria-label={tr("管理 {0} 的 MCP 连接 ID", connection.name)}
                      icon={<Bot size={14} />}
                      onClick={onManageMcp}
                    />
                  </Tooltip>
                  <Tooltip title={tr("编辑")}>
                    <Button
                      size="small"
                      type="text"
                      aria-label={tr("编辑")}
                      icon={<ClipboardPenLine size={14} />}
                      onClick={onEdit}
                    />
                  </Tooltip>
                  <Popconfirm
                    title={tr("删除连接")}
                    description={groups.length > 1
                      ? tr("将从全部 {0} 个分组删除此连接。只想移出一个分组，请编辑连接并取消勾选该分组。", groups.length)
                      : tr("确认删除这个连接配置？")}
                    okText={tr("删除")}
                    cancelText={tr("取消")}
                    onConfirm={onDelete}
                  >
                    <Tooltip title={tr("删除")}>
                      <Button size="small" type="text" danger aria-label={tr("删除")} icon={<Trash2 size={14} />} />
                    </Tooltip>
                  </Popconfirm>
                </Space>
              </div>
            ),
            children: (
              <>
                {connection.notes && <div className="saved-conn-notes">{connection.notes}</div>}
                <dl className="saved-conn-meta">
                  <div>
                    <dt>{tr("创建时间")}</dt>
                    <dd>{formatTimestamp(connection.createdAt)}</dd>
                  </div>
                  <div>
                    <dt>{tr("更新时间")}</dt>
                    <dd>{formatTimestamp(connection.updatedAt)}</dd>
                  </div>
                  <div>
                    <dt className="saved-file-export-label">
                      {tr("导出连接文件")}
                      <Tooltip
                        trigger={["hover", "focus", "click"]}
                        title={trNode("导出的 JSON 包含{0}连接信息、服务器指纹及已保存的凭据（含 TOTP 密钥）。请妥善保管。", <strong>{tr("明文")}</strong>)}
                      >
                        <Button
                          size="small"
                          type="text"
                          aria-label={tr("导出连接文件说明")}
                          icon={<CircleHelp size={14} />}
                        />
                      </Tooltip>
                    </dt>
                    <dd>
                      <Button size="small" icon={<Download size={14} />} onClick={onExport}>
                        {tr("导出")}
                      </Button>
                    </dd>
                  </div>
                </dl>
              </>
            ),
          },
        ]}
      />
    </div>
  );

  return (
    <Dropdown
      trigger={["contextMenu"]}
      menu={{
        items: [
          { key: "connect", label: tr("连接"), icon: <Plug size={14} />, onClick: onConnect },
          { key: "mcp", label: tr("查看 MCP 信息"), icon: <Bot size={14} />, onClick: onManageMcp },
          { key: "edit", label: tr("编辑"), icon: <ClipboardPenLine size={14} />, onClick: onEdit },
        ],
      }}
    >
      {row}
    </Dropdown>
  );
}
