import { Alert, Typography } from "antd";
import { ArrowRight, Layers, RotateCcw } from "lucide-react";
import type { UpgradePlan } from "./model";
import styles from "../AppStorePanel.module.css";
import css from "./Compose.module.css";

export function ComposeUpgrade({ plan, database }: { plan: UpgradePlan; database: boolean }) {
  const { from, to, running, recovery } = plan;
  return <div className={styles.dialog}>
    <div className={css.versions}>
      <div>
        <Typography.Text type="secondary">{recovery ? "尝试更新至" : "当前版本"}</Typography.Text>
        <strong>{recovery ? to : from}</strong>
      </div>
      <ArrowRight size={20} aria-hidden="true" />
      <div>
        <Typography.Text type="secondary">{recovery ? "恢复至" : "新版本"}</Typography.Text>
        <strong>{recovery ? from : to}</strong>
      </div>
    </div>
    <div className={css.upgradeNote}>
      <Layers size={16} aria-hidden="true" />
      <div>
        <Typography.Text strong>保留数据和设置</Typography.Text>
        <div className={styles.descriptionText}>复用原数据卷、Docker 网络和监听设置。{database && "数据库配置、密码和备份计划不变。"}</div>
      </div>
    </div>
    <div className={css.upgradeNote}>
      <RotateCcw size={16} aria-hidden="true" />
      <div>
        <Typography.Text strong>{recovery ? "恢复原镜像和编排" : "失败自动回滚"}</Typography.Text>
        <div className={styles.descriptionText}>{recovery
          ? running ? "重新启动服务并检查健康状态。请确认其他设备未在更新此应用。" : "恢复后保持停止，不进行在线健康检查。"
          : running ? "新容器启动或健康检查失败时，自动恢复原镜像和编排。"
          : "容器保持停止，不进行在线健康检查。重建失败时，自动恢复原镜像和编排。"}</div>
      </div>
    </div>
    <Alert showIcon type="warning" title={
      (running ? "重建容器会短暂中断服务。" : "") + (recovery ? "恢复版本不会还原卷内数据。" : "回滚不会撤销数据变更，建议先备份。")
    } />
  </div>;
}
