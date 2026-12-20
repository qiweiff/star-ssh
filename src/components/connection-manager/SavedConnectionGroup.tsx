import { Button, Collapse, Dropdown, Popconfirm, Space, Tag, Tooltip, Typography } from "antd";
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

function DragHandle({ onMouseDown, hint = "拖动排序" }: { onMouseDown: React.MouseEventHandler<HTMLSpanElement>; hint?: string }) {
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
  group: ConnectionGroup;
  expanded: boolean;
  dragId?: string;
  dropTarget?: ConnectionDropTarget;
  groupDragName?: string;
  groupDropTarget?: GroupDropTarget;
  onToggle: () => void;
  onConnect: (conn: SavedConnection) => void;
  onEdit: (conn: SavedConnection) => void;
  onManageMcp: (conn: SavedConnection) => void;
  onManageGroupMcp: (groupName: string) => void;
  onDelete: (id: string) => void;
  onExport: (id: string) => void;
  onDragMouseDown: (e: React.MouseEvent<HTMLElement>, connId: string, groupName: string) => void;
  onGroupDragMouseDown: (e: React.MouseEvent<HTMLElement>, groupName: string) => void;
  onDeleteGroup: (groupName: string) => void;
  onRenameGroup: (groupName: string) => void;
  saving: boolean;
};

export function SavedGroupPanel({
  group,
  expanded,
  dragId,
  dropTarget,
  groupDragName,
  groupDropTarget,
  onToggle,
  onConnect,
  onEdit,
  onManageMcp,
  onManageGroupMcp,
  onDelete,
  onExport,
  onDragMouseDown,
  onGroupDragMouseDown,
  onDeleteGroup,
  onRenameGroup,
  saving,
}: SavedGroupPanelProps) {
  const isDropTarget = dropTarget?.group === group.name && dropTarget.anchorId === undefined;
  const isEmpty = group.connections.length === 0;
  const isNamedGroup = group.name !== "";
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
              label: "MCP 连接 ID",
              icon: <Bot size={14} />,
              disabled: !isNamedGroup || saving,
              onClick: () => onManageGroupMcp(group.name),
            },
            {
              key: "rename",
              label: "重命名",
              icon: <Pencil size={14} />,
              disabled: !isNamedGroup || saving,
              onClick: () => onRenameGroup(group.name),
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
          <DragHandle onMouseDown={(event) => onGroupDragMouseDown(event, group.name)} />
          <button type="button" className="saved-group-toggle" aria-expanded={expanded} onClick={onToggle}>
            <DisclosureIcon expanded={expanded} />
            {expanded ? (
              <FolderOpen size={15} className="group-icon" />
            ) : (
              <Folder size={15} className="group-icon" />
            )}
            <Typography.Text strong className="group-label">
              {group.label}
            </Typography.Text>
            <Typography.Text type="secondary" className="group-count">
              {group.connections.length}
            </Typography.Text>
          </button>
          {isEmpty && isNamedGroup && (
            <Popconfirm
              title="删除分组"
              description={`删除空分组「${group.label}」后，该分组的 MCP 连接 ID 将失效。`}
              okText="删除"
              cancelText="取消"
              onConfirm={() => onDeleteGroup(group.name)}
            >
              <Button
                size="small"
                type="text"
                danger
                icon={<Trash2 size={12} />}
                onClick={(e) => e.stopPropagation()}
                aria-label="删除分组"
              />
            </Popconfirm>
          )}
        </div>
      </Dropdown>
      {expanded && (
        <div className="saved-group-items">
          {group.connections.map((conn) => (
            <SavedConnectionRow
              key={conn.id}
              connection={conn}
              groupName={group.name}
              dragId={dragId}
              dropTarget={dropTarget?.group === group.name ? dropTarget : undefined}
              onConnect={() => onConnect(conn)}
              onEdit={() => onEdit(conn)}
              onManageMcp={() => onManageMcp(conn)}
              onDelete={() => onDelete(conn.id)}
              onExport={() => onExport(conn.id)}
              onDragMouseDown={onDragMouseDown}
            />
          ))}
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
  groupName: string;
  dragId?: string;
  dropTarget?: ConnectionDropTarget;
  onConnect: () => void;
  onEdit: () => void;
  onManageMcp: () => void;
  onDelete: () => void;
  onExport: () => void;
  onDragMouseDown: (e: React.MouseEvent<HTMLElement>, connId: string, groupName: string) => void;
};

function SavedConnectionRow({
  connection,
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
            <DragHandle
              hint="拖动排序或移至其他分组，按住 Ctrl 拖动可同时加入另一组"
              onMouseDown={(event) => onDragMouseDown(event, connection.id, groupName)}
            />
            <DisclosureIcon expanded={Boolean(isActive)} />
          </span>
        )}
        items={[
          {
            key: connection.id,
            label: (
              <div className="saved-conn-summary">
                <div className="saved-conn-name">
                  <Typography.Text strong ellipsis>{connection.name}</Typography.Text>
                  {groups.length > 1 && (
                    <Tooltip title={groups.map(connectionGroupLabel).join("、")}>
                      <Tag>{groups.length} 个分组</Tag>
                    </Tooltip>
                  )}
                </div>
                <Typography.Text type="secondary" ellipsis>
                  {formatConnectionTarget(connection)}
                </Typography.Text>
              </div>
            ),
            extra: (
              <Space onClick={(e) => e.stopPropagation()}>
                <Tooltip title="连接">
                  <Button
                    size="small"
                    type="primary"
                    aria-label="连接"
                    icon={<Plug size={14} />}
                    onClick={onConnect}
                  />
                </Tooltip>
                <Tooltip title="MCP 连接 ID">
                  <Button
                    size="small"
                    aria-label={`管理 ${connection.name} 的 MCP 连接 ID`}
                    icon={<Bot size={14} />}
                    onClick={onManageMcp}
                  />
                </Tooltip>
                <Tooltip title="编辑">
                  <Button
                    size="small"
                    aria-label="编辑"
                    icon={<ClipboardPenLine size={14} />}
                    onClick={onEdit}
                  />
                </Tooltip>
                <Popconfirm
                  title="删除连接"
                  description={groups.length > 1
                    ? `将从全部 ${groups.length} 个分组删除此连接。只想移出当前分组，请编辑连接并取消勾选「${connectionGroupLabel(groupName)}」。`
                    : "确认删除这个连接配置？"}
                  okText="删除"
                  cancelText="取消"
                  onConfirm={onDelete}
                >
                  <Tooltip title="删除">
                    <Button size="small" danger aria-label="删除" icon={<Trash2 size={14} />} />
                  </Tooltip>
                </Popconfirm>
              </Space>
            ),
            children: (
              <>
                {connection.notes && <div className="saved-conn-notes">{connection.notes}</div>}
                <dl className="saved-conn-meta">
                  <div>
                    <dt>创建</dt>
                    <dd>{formatTimestamp(connection.createdAt)}</dd>
                  </div>
                  <div>
                    <dt>更新</dt>
                    <dd>{formatTimestamp(connection.updatedAt)}</dd>
                  </div>
                  <div>
                    <dt className="saved-file-export-label">
                      导出连接文件
                      <Tooltip
                        trigger={["hover", "focus", "click"]}
                        title={<>导出的 JSON 包含用于分发的<strong>明文</strong>连接信息、服务器指纹及已保存的凭据（含 TOTP 密钥）。请妥善保管。</>}
                      >
                        <Button
                          size="small"
                          type="text"
                          aria-label="导出连接文件说明"
                          icon={<CircleHelp size={14} />}
                        />
                      </Tooltip>
                    </dt>
                    <dd>
                      <Button size="small" icon={<Download size={14} />} onClick={onExport}>
                        导出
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
          { key: "connect", label: "连接", icon: <Plug size={14} />, onClick: onConnect },
          { key: "mcp", label: "查看 MCP 信息", icon: <Bot size={14} />, onClick: onManageMcp },
          { key: "edit", label: "编辑", icon: <ClipboardPenLine size={14} />, onClick: onEdit },
        ],
      }}
    >
      {row}
    </Dropdown>
  );
}
