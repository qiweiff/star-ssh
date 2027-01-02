import { Fragment, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { App, Input, Select, Switch, type InputRef } from "antd";
import {
  ArrowUpRight, Bot, ChevronRight, ChevronsUpDown, Contrast, Crosshair, Fingerprint, Info, PanelsTopLeft,
  Search, ShieldAlert, SlidersHorizontal, SquareTerminal,
} from "lucide-react";
import type { PreferencesController } from "../../hooks/useAppPreferences";
import { usePanelData } from "../../hooks/usePanelData";
import { languageNames, selectLanguage, tr, useLanguage, type Language } from "../../i18n";
import { useWorkbenchTheme } from "../../theme/appearance";
import { ThemePicker, ThemePreview } from "../../theme/ThemePicker";
import { pageTitle } from "../../workspace/menuEntries";
import { menuPages, useMenuPreferences } from "../../workspace/menuPreferences";
import { loadCatalog } from "../app-store/store";
import { SettingsPage } from "./SettingsLayout";
import { DefaultMenuSetting } from "./DefaultMenuSetting";
import { preferenceGroups, searchPreferences, type Preference, type PreferenceGroup } from "./preferencesSearch";

const localCatalog = () => loadCatalog(false);

function LanguageSetting() {
  const { preference, locale } = useLanguage();
  const { message } = App.useApp();
  return <Select<Language>
    aria-label={tr("界面语言")}
    className="preference-language"
    variant="borderless"
    suffixIcon={<ChevronsUpDown size={14} />}
    value={preference}
    popupMatchSelectWidth={220}
    options={[
      { value: "system", label: preference === "system" ? tr("跟随系统（{0}）", languageNames[locale]) : tr("跟随系统") },
      ...Object.entries(languageNames).map(([value, label]) => ({ value, label })),
    ]}
    onChange={language => {
      if (!selectLanguage(language)) message.warning(tr("语言已切换，但无法保存到本机。下次启动将恢复原设置。"));
    }}
  />;
}

function McpConfirmationGuide({ copy }: { copy: ReturnType<typeof preferenceGroups>["confirmation"] }) {
  const icons = { scope: Crosshair, risk: ShieldAlert, ssh: SquareTerminal };
  return <>
    <section className="preference-group">
      <h2>{copy.title}</h2>
      <div className="preference-list">
        {copy.cases.map(({ key, label, description }) => {
          const Icon = icons[key];
          return <div key={key} className="preference-item preference-mcp-case">
            <Icon size={20} aria-hidden />
            <span className="preference-copy">
              <span className="preference-name">{label}</span>
              <span className="preference-description">{description}</span>
            </span>
          </div>;
        })}
      </div>
    </section>
    <aside className="preference-group preference-mcp-note" id="mcp-prompt-note" role="note">
      <Info size={18} aria-hidden />
      <div className="preference-copy">
        <strong>{copy.note}</strong>
        <span>{copy.behavior}</span>
        <span>{copy.limits}</span>
        <span>{copy.reconnect}</span>
      </div>
    </aside>
  </>;
}

function isPromptSetting(key: Preference["key"]) {
  return key === "reduceAiConfirmations" || key === "allowAiSshFallback";
}

export default function PreferencesPanel({ active, appearance, preferences, onAbout }: {
  active: boolean;
  appearance: boolean;
  preferences: PreferencesController;
  onAbout: () => void;
}) {
  const pages = {
    general: { label: tr("通用"), icon: SlidersHorizontal },
    appearance: { label: tr("外观"), icon: Contrast },
    menu: { label: tr("工作区菜单"), icon: PanelsTopLeft },
    security: { label: tr("服务器指纹"), icon: Fingerprint },
    mcp: { label: "AI / MCP", icon: Bot },
    about: { label: tr("应用更新"), icon: Info },
  };
  type Page = keyof typeof pages;
  const [page, setPage] = useState<Page>(appearance ? "appearance" : "general");
  const [query, setQuery] = useState("");
  const searching = !!query.trim();
  const input = useRef<InputRef>(null);
  const body = useRef<HTMLDivElement>(null);
  const theme = useWorkbenchTheme();
  const pinned = useMenuPreferences();
  const version = usePanelData(page === "about" || searching ? "version" : undefined, getVersion);
  const catalog = usePanelData(searching ? "menu" : undefined, localCatalog);
  const groups = preferenceGroups(searching
    ? [...menuPages.map(pageTitle), ...(catalog.data?.apps.map(app => app.name) ?? [])]
    : [], preferences.values.allowAiSshFallback);
  useEffect(() => {
    if (!active) return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f") return;
      // The connection drawer stays mounted even when it is closed.
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (Array.from(dialogs).some(dialog => dialog.getClientRects().length && getComputedStyle(dialog).visibility === "visible")) return;
      event.preventDefault();
      input.current?.focus({ cursor: "all" });
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
  useEffect(() => { body.current?.scrollTo(0, 0); }, [page, query]);

  function navigate(next: Page) {
    setQuery("");
    setPage(next);
  }

  function row({ key, label, description }: Preference) {
    const mcp = isPromptSetting(key);
    const copy = <span className="preference-copy">
      <span className="preference-name">{label}{mcp && <span className="preference-default">{tr("默认关闭")}</span>}</span>
      <span className="preference-description" id={`hint-${key}`}>{description}</span>
    </span>;
    if (key === "theme" || key === "menu" || key === "about") {
      return <button className="preference-item" type="button" key={key}
        onClick={() => key === "about" ? onAbout() : navigate(key === "theme" ? "appearance" : "menu")}>
        {copy}
        <span className="preference-value">
          {key === "theme" && <><ThemePreview theme={theme} compact />{theme.label}</>}
          {key === "menu" && tr("{0} 个常用入口", pinned.length)}
          {key === "about" && version.data && `v${version.data}`}
          {key === "about" ? <ArrowUpRight size={15} /> : <ChevronRight size={15} />}
        </span>
      </button>;
    }
    return <div key={key} className="preference-item">
      {copy}
      {key === "language" ? <LanguageSetting /> : <Switch
        checked={preferences.values[key]}
        disabled={preferences.saving}
        aria-label={label}
        aria-describedby={`hint-${key}${mcp ? " mcp-prompt-note" : ""}`}
        onChange={enabled => preferences.onChange(key, enabled)}
      />}
    </div>;
  }

  function content() {
    let visible: PreferenceGroup[];
    if (searching) visible = searchPreferences(groups.searchable, query);
    else if (page === "appearance") return <ThemePicker />;
    else if (page === "menu") return <DefaultMenuSetting />;
    else visible = groups[page];

    if (!visible.length) return <p className="preferences-empty" role="status">{tr("未找到匹配的设置")}</p>;
    return visible.map(group => <Fragment key={group.title}>
      <section className="preference-group">
        <h2>{group.title}</h2>
        <div className="preference-list">{group.items.map(row)}</div>
        {group.hint && <p className="preference-hint">{group.hint}</p>}
      </section>
      {group.items.some(item => isPromptSetting(item.key)) && <McpConfirmationGuide copy={groups.confirmation} />}
    </Fragment>);
  }

  const search = <Input ref={input} value={query} onChange={event => setQuery(event.target.value)}
    onKeyDown={event => { if (event.key === "Escape" && !event.nativeEvent.isComposing) setQuery(""); }}
    className="preferences-search" allowClear prefix={<Search size={15} />}
    aria-label={tr("搜索设置")} placeholder={tr("搜索设置")} />;
  return <SettingsPage section="preferences" actions={search} bodyClassName="preferences-panel">
    <nav className="preferences-categories" aria-label={tr("偏好设置")}>
      {(Object.keys(pages) as Page[]).map(key => {
        const { label, icon: Icon } = pages[key];
        return <button key={key} type="button" aria-current={page === key && !searching ? "page" : undefined}
          onClick={() => navigate(key)}>
          <Icon size={16} aria-hidden />{label}
        </button>;
      })}
    </nav>
    <div ref={body} className="preferences-body" role="region" aria-label={searching ? tr("搜索结果") : pages[page].label}>
      {content()}
    </div>
  </SettingsPage>;
}
