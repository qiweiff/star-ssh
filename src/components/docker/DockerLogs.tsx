import { tr } from "../../i18n";
import { useEffect, useRef } from "react";
import { PanelLoading } from "../Loading";
import { Button, Input, Select, Tag } from "antd";
import { filterLogs, logStatusColor, logStatusText } from "./dockerShared";
import { DockerPage, DockerToolbar } from "./dockerUi";
import type { DockerLogsState } from "./types";

type DockerLogsProps = {
  logsState: DockerLogsState;
  onKeyword: (value: string) => void;
  onTail: (tail: number) => void;
  onFollow: () => void;
  onStop: () => void;
  onBack: () => void;
};

export function DockerLogs({
  logsState,
  onKeyword,
  onTail,
  onFollow,
  onStop,
  onBack,
}: DockerLogsProps) {
  const viewRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    const element = viewRef.current;
    if (!element || !logsState.following) {
      return;
    }
    element.scrollTop = element.scrollHeight;
  }, [logsState.logs, logsState.following]);

  return (
    <DockerPage>
      <DockerToolbar
        title={logsState.streamKind === "compose" ? tr("{0} Compose 日志", logsState.project) : tr("{0} 日志", logsState.target)}
        subtitle={logsState.target}
        onBack={onBack}
        extra={
          <Tag color={logStatusColor(logsState.status)}>{logStatusText(logsState.status)}</Tag>
        }
      />
      <div className="docker-log-console">
        <div className="docker-log-toolbar">
          <Input.Search
            allowClear
            size="small"
            placeholder={tr("搜索日志")}
            value={logsState.keyword}
            onChange={(event) => onKeyword(event.target.value)}
          />
          <Select
            size="small"
            className="docker-log-tail"
            value={logsState.tail}
            options={[100, 200, 500, 1000, 2000].map((value) => ({
              label: tr("{0} 行", value),
              value,
            }))}
            onChange={onTail}
          />
          {logsState.following ? (
            <Button size="small" onClick={onStop}>
              {tr("停止跟随")}
            </Button>
          ) : (
            <Button size="small" type="primary" onClick={onFollow}>
              {tr("开始跟随")}
            </Button>
          )}
          <Button
            size="small"
            onClick={() => {
              const element = viewRef.current;
              if (element) {
                element.scrollTop = element.scrollHeight;
              }
            }}
          >
            {tr("到底部")}
          </Button>
        </div>
        {logsState.loading && !logsState.logs
          ? <PanelLoading label={tr("正在连接日志流")} layout="editor" />
          : <pre ref={viewRef} className="docker-log-view">{filterLogs(logsState.logs, logsState.keyword)}</pre>}
      </div>
    </DockerPage>
  );
}
