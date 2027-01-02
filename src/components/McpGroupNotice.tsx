import { tr } from "../i18n";
import { Alert, Typography } from "antd";

export function McpGroupNotice({ group }: { group?: string }) {
  return (
    <>
      <Typography.Text type="secondary">
        {tr("AI 可查看组内服务器的名称和备注，并连接当前及以后加入该组的服务器。")}
      </Typography.Text>
      {group === "" && (
        <Alert type="warning" showIcon title={tr("生成前请先升级所有同步设备")}
          description={tr("v0.2.8 及更早版本收到默认分组 ID 后将无法继续同步配置。新建连接默认加入此组，也会在授权范围内。")} />
      )}
    </>
  );
}
