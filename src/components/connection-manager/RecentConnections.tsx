import { tr } from "../../i18n";
import { useId } from "react";
import { Tooltip } from "antd";
import { Server } from "lucide-react";
import type { SavedConnection } from "../../types";
import { formatConnectionTarget } from "../../utils/connections";

type Props = {
  connections: readonly SavedConnection[];
  onConnect: (connection: SavedConnection) => void;
  className: string;
};

export function RecentConnections({ connections, onConnect, className }: Props) {
  const titleId = useId();
  return (
    <section className={`recent-connections ${className}`} aria-labelledby={titleId}>
      <h2 id={titleId}>{tr("最近连接")}</h2>
      {connections.length ? (
        <ul className="recent-connections-list">
          {connections.map((connection) => {
            const target = formatConnectionTarget(connection);
            return (
              <li key={connection.id}>
                <Tooltip title={<>{connection.name}<br />{target}</>}>
                  <button className="recent-connection" type="button" onClick={() => onConnect(connection)}>
                    <Server size={16} aria-hidden="true" />
                    <span className="recent-connection-name">{connection.name}</span>
                    <span className="recent-connection-target">{target}</span>
                  </button>
                </Tooltip>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="recent-connections-empty">{tr("暂无最近连接")}</p>
      )}
    </section>
  );
}
