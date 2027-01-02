import { tr } from "../i18n";
import { App } from "antd";
import { Check } from "lucide-react";
import { selectTheme, useWorkbenchTheme } from "./appearance";
import { themes } from "./palettes";

export function ThemePicker() {
  const current = useWorkbenchTheme();
  const { message } = App.useApp();
  return (
    <fieldset className="theme-picker">
      <legend>{tr("颜色主题")}</legend>
      <div className="theme-grid">
        {themes.map((theme) => (
          <label key={theme.id} className="theme-option">
            <input
              type="radio"
              name="workbench-theme"
              value={theme.id}
              checked={current === theme}
              onChange={() => {
                if (!selectTheme(theme)) message.warning(tr("主题已应用，本机存储不可用，下次启动将恢复默认主题。"));
              }}
            />
            <span className="theme-preview" style={theme.css} aria-hidden="true">
              <span className="theme-preview-sidebar"><i /><i /><i /></span>
              <span className="theme-preview-editor"><i /><i /><i /><i /></span>
            </span>
            <span className="theme-caption">
              <strong>{theme.label}</strong>
              <small>{theme.scheme === "dark" ? tr("深色") : tr("浅色")}</small>
              {current === theme && <Check size={15} aria-hidden="true" />}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
