import { tr } from "../i18n";
import { App } from "antd";
import { Check } from "lucide-react";
import { selectTheme, useWorkbenchTheme } from "./appearance";
import { themes, type WorkbenchTheme } from "./palettes";

export function ThemePreview({ theme, compact }: { theme: WorkbenchTheme; compact?: boolean }) {
  return <span className={compact ? "theme-preview compact" : "theme-preview"} style={theme.css} aria-hidden="true">
    <span className="theme-preview-sidebar"><i /><i /><i /></span>
    <span className="theme-preview-editor"><i /><i /><i /><i /></span>
  </span>;
}

export function ThemePicker() {
  const current = useWorkbenchTheme();
  const { message } = App.useApp();
  return <div role="radiogroup" aria-label={tr("颜色主题")}>
    {(["dark", "light"] as const).map(scheme => (
      <section className="preference-group" key={scheme}>
        <h2>{scheme === "dark" ? tr("深色") : tr("浅色")}</h2>
        <div className="preference-list">
          {themes.filter(theme => theme.scheme === scheme).map(theme => (
            <label key={theme.id} className="preference-item theme-option">
              <input
                type="radio"
                name="workbench-theme"
                value={theme.id}
                checked={current === theme}
                onChange={() => {
                  if (!selectTheme(theme)) message.warning(tr("主题已应用，本机存储不可用，下次启动将恢复默认主题。"));
                }}
              />
              <ThemePreview theme={theme} />
              <span className="preference-copy">{theme.label}</span>
              {current === theme && <span className="theme-current" aria-hidden="true">{tr("当前")}<Check size={15} /></span>}
            </label>
          ))}
        </div>
      </section>
    ))}
  </div>;
}
