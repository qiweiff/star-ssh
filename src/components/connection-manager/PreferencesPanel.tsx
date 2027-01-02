import { Fragment, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { App, Input, Select, Switch, type InputRef } from "antd";
import {
  ArrowUpRight, Bot, ChevronRight, ChevronsUpDown, Contrast, Crosshair, Fingerprint, Info, PanelsTopLeft,
  Search, ShieldAlert, SlidersHorizontal, SquareTerminal,
} from "lucide-react";
import { useAppPreferences } from "../../hooks/useAppPreferences";
import { usePanelData } from "../../hooks/usePanelData";
import { useWindowReady } from "../../hooks/useWindowControls";
import { languageNames, selectLanguage, tr, useLanguage, type Language } from "../../i18n";
import { useWorkbenchTheme } from "../../theme/appearance";
import { ThemePicker, ThemePreview } from "../../theme/ThemePicker";
import { appErrorMessage } from "../../utils/errors";
import { pageTitle } from "../../workspace/menuEntries";
import { menuPages, useMenuPreferences } from "../../workspace/menuPreferences";
import { loadCatalog } from "../app-store/store";
import { WindowFrame } from "../WindowFrame";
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

function PreferencesWindow({ preferences }: { preferences: NonNullable<ReturnType<typeof useAppPreferences>> }) {
  const pages = {
    general: { label: tr("通用"), icon: SlidersHorizontal },
    appearance: { label: tr("外观"), icon: Contrast },
    menu: { label: tr("工作区菜单"), icon: PanelsTopLeft },
    security: { label: tr("服务器指纹"), icon: Fingerprint },
    mcp: { label: "AI / MCP", icon: Bot },
    about: { label: tr("关于"), icon: Info },
  };
  type Page = keyof typeof pages;
  const [page, setPage] = useState<Page>(() =>
    new URLSearchParams(location.search).get("section") === "appearance" ? "appearance" : "general");
  const [query, setQuery] = useState("");
  const searching = !!query.trim();
  const input = useRef<InputRef>(null);
  const body = useRef<HTMLElement>(null);
  const { message } = App.useApp();
  const theme = useWorkbenchTheme();
  const pinned = useMenuPreferences();
  const version = usePanelData(page === "about" || searching ? "version" : undefined, getVersion);
  const catalog = usePanelData(searching ? "menu" : undefined, localCatalog);
  const groups = preferenceGroups(searching
    ? [...menuPages.map(pageTitle), ...(catalog.data?.apps.map(app => app.name) ?? [])]
    : []);
  const title = tr("偏好设置");
  useEffect(() => {
    const listener = getCurrentWindow().listen("preferences-show-appearance", () => navigate("appearance"));
    return () => { void listener.then(stop => stop()).catch(() => {}); };
  }, []);
  useWindowReady();
  useEffect(() => {
    void getCurrentWindow().setTitle(title).catch(error => message.error(appErrorMessage(error)));
  }, [title, message]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        input.current?.focus({ cursor: "all" });
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => { body.current?.scrollTo(0, 0); }, [page, query]);

  function navigate(next: Page) {
    setQuery("");
    setPage(next);
  }

  function run(command: Promise<void>) {
    void command.catch(error => message.error(appErrorMessage(error)));
  }

  function row({ key, label, description }: Preference) {
    const mcp = key === "reduceAiConfirmations";
    const copy = <span className="preference-copy">
      <span className="preference-name">{label}{mcp && <span className="preference-default">{tr("默认关闭")}</span>}</span>
      <span className="preference-description" id={`hint-${key}`}>{description}</span>
    </span>;
    if (key === "theme" || key === "menu" || key === "about") {
      return <button className="preference-item" type="button" key={key}
        onClick={() => key === "about" ? run(emitTo("main", "preferences-open-about")) : navigate(key === "theme" ? "appearance" : "menu")}>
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
      {group.items.some(item => item.key === "reduceAiConfirmations") && <McpConfirmationGuide copy={groups.confirmation} />}
    </Fragment>);
  }

  return <div className="preferences-window">
    <aside className="preferences-sidebar">
      <Input ref={input} value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape" && !event.nativeEvent.isComposing) setQuery(""); }}
        variant="filled" allowClear prefix={<Search size={15} />}
        aria-label={tr("搜索设置")} placeholder={tr("搜索设置")} />
      <nav aria-label={title}>
        {(Object.keys(pages) as Page[]).map(key => {
          const { label, icon: Icon } = pages[key];
          return <button key={key} type="button" aria-current={page === key && !searching ? "page" : undefined}
            onClick={() => navigate(key)}>
            <Icon size={16} aria-hidden="true" />{label}
          </button>;
        })}
      </nav>
    </aside>
    <header className="preferences-header" data-tauri-drag-region>
      <button type="button" onClick={() => navigate("general")}>{tr("设置")}</button>
      <ChevronRight size={14} aria-hidden="true" />
      <h1 data-tauri-drag-region>{searching ? tr("搜索结果") : pages[page].label}</h1>
    </header>
    <main ref={body} className="preferences-body">{content()}</main>
    <WindowFrame
      onMinimize={() => run(getCurrentWindow().minimize())}
      onToggleMaximize={() => run(getCurrentWindow().toggleMaximize())}
      onClose={() => run(getCurrentWindow().close())}
    />
  </div>;
}

export default function PreferencesPanel() {
  const preferences = useAppPreferences();
  return preferences && <PreferencesWindow preferences={preferences} />;
}
