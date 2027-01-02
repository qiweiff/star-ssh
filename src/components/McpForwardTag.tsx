import { Tag, Tooltip } from "antd";
import { tr } from "../i18n";

export function McpForwardTag() {
  return (
    <Tooltip
      title={tr("MCP 在后台维持此转发，无需打开终端。关闭终端后仍会运行，可在「端口转发」中停用或删除。")}
      trigger={["hover", "focus"]}
    >
      <Tag color="processing" tabIndex={0}>{tr("MCP 后台")}</Tag>
    </Tooltip>
  );
}
