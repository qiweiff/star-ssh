import React, { lazy, Suspense, useEffect, useMemo } from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { App as AntApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import enUS from "antd/locale/en_US";
import ruRU from "antd/locale/ru_RU";
import jaJP from "antd/locale/ja_JP";
import { GeneratedTitleTooltip } from "./components/GeneratedTitleTooltip";
import { TextContextMenu } from "./components/TextContextMenu";
import { onLocaleChange, useLanguage } from "./i18n";
import { installNativeClipboardBridge } from "./utils/clipboard";
import { applyWorkbenchTheme, useWorkbenchTheme } from "./theme/appearance";
import { antTheme } from "./theme/antd";
import "antd/dist/reset.css";
import "./App.css";

// Cancel the WebView menu even when a component stops event propagation.
window.addEventListener("contextmenu", (event) => event.preventDefault(), { capture: true });

applyWorkbenchTheme();
installNativeClipboardBridge();

// The secondary webview must never restore SSH sessions or start another updater.
const settings = isTauri()
  ? getCurrentWindow().label === "preferences"
  : new URLSearchParams(location.search).get("window") === "preferences";
const WindowContent = settings
  ? lazy(() => import("./components/connection-manager/PreferencesPanel"))
  : lazy(() => import("./App"));
const antdLocales = { "zh-CN": zhCN, en: enUS, ru: ruRU, ja: jaJP };

function WindowBody() {
  const { message } = AntApp.useApp();
  // Toast text is a snapshot. Clear old notices without remounting SSH tabs.
  useEffect(() => onLocaleChange(() => message.destroy()), [message]);
  return <>
    <GeneratedTitleTooltip />
    <TextContextMenu />
    <Suspense fallback={null}><WindowContent /></Suspense>
  </>;
}

function App() {
  const { locale } = useLanguage();
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  const activeTheme = useWorkbenchTheme();
  const config = useMemo(() => antTheme(activeTheme), [activeTheme]);
  return (
    <ConfigProvider locale={antdLocales[locale]} theme={config} tooltip={{ trigger: ["hover", "focus"] }} wave={{ disabled: true }}>
      <AntApp><WindowBody /></AntApp>
    </ConfigProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
