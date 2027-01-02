import { tr } from "../../../i18n";
import { useId, useState } from "react";
import { Alert, Button, Input, InputNumber, Segmented, Space, Typography } from "antd";
import { Settings2 } from "lucide-react";
import { databaseFields, parseSettings } from "./database";
import type { DatabaseActions } from "./DatabaseConsole";
import { useStoreMenuGuard } from "../storeMenu";
import css from "./Compose.module.css";

export function DatabaseSettings({ engine, config, locked, ready, confirm }: DatabaseActions & { config: string }) {
  const id = useId();
  const [mode, setMode] = useState("fields");
  const [draft, edit] = useState<{ original: string; text: string }>();
  const fields = databaseFields(engine);
  const saved = draft?.text.trim() === config.trim();
  useStoreMenuGuard(false, !!draft && !saved);
  const text = saved ? config : draft?.text ?? config;
  const parsed = parseSettings(engine, text);
  const stale = draft && draft.original !== config && !saved;
  const update = (value: string) => edit({ original: stale ? draft.original : config, text: value });
  return <section className={css.box}>
    <div className={css.runHeader}>
      <div className={css.heading}><Settings2 size={17} />{tr("参数配置")}</div>
      <Segmented options={[{ value: "fields", label: tr("常用参数") }, { value: "raw", label: tr("配置原文") }]}
        value={mode} onChange={setMode} />
    </div>
    {mode === "raw" || !parsed
      ? <Input.TextArea autoComplete="off" value={text} rows={5} onChange={e => update(e.target.value)} />
      : <div className={css.columns}>
        {fields.map((f, i) => <div className={css.field} key={f.label}>
          <label htmlFor={`${id}-${i}`}>{f.label}</label>
          <InputNumber id={`${id}-${i}`} className={css.port} value={parsed[i]} min={f.min} max={f.max}
            precision={0} suffix={f.unit} onChange={n => {
              if (n != null && n >= f.min && n <= f.max)
                update(fields.map((field, j) => field.line(i === j ? n : parsed[j])).join("\n") + "\n");
            }}/>
        </div>)}
      </div>}
    <Typography.Text type="secondary">{tr("仅可修改以上两项参数，监听和凭据由 StarSSH 管理。")}
      {engine === "redis" && tr("使用 RDB 持久化，异常关机可能丢失上次快照后的写入。")} {tr("应用时将重启服务并检查运行状态。")}</Typography.Text>
    {(!parsed || stale) && <Alert type="warning" showIcon title={stale ? tr("配置已变化，请重置后再编辑。") : tr("配置无效，请核对原有参数的名称、顺序、单位和数值范围。")} />}
    <Space>
      <Button type="primary" disabled={locked || !ready || !parsed || !!stale || text.trim() === config.trim()} onClick={() =>
        confirm(tr("应用配置并重启服务？"), tr("当前连接会中断。如果服务无法启动，将尝试恢复原配置。"),
          { kind: "configure", text: text.trim() + "\n", expected: config })}>{tr("应用并重启")}</Button>
      <Button disabled={locked || !draft || saved} onClick={() => edit(undefined)}>{tr("重置")}</Button>
    </Space>
  </section>;
}
