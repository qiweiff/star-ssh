import { createElement, Fragment, useSyncExternalStore, type ReactNode } from "react";
import { readStoredValue, watchStoredValue, writeStoredValue } from "../utils/appStorage";
import en from "./en.json";
import ja from "./ja.json";
import ru from "./ru.json";
import { translateNative } from "./native";

export const languageNames = { "zh-CN": "简体中文", en: "English", ru: "Русский", ja: "日本語" };
export type Locale = keyof typeof languageNames;
export type Language = Locale | "system";
const catalogs: Record<Exclude<Locale, "zh-CN">, Record<string, string>> = { en, ja, ru };
const storageKey = "language";

export function parseLanguage(value: unknown): Language {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(languageNames, value) ? value as Locale : "system";
}

export function resolveLanguage(preference: Language, languages: readonly string[]): Locale {
  if (preference !== "system") return preference;
  for (const language of languages) {
    const code = language.split(/[-_]/, 1)[0].toLowerCase();
    if (code === "zh") return "zh-CN";
    if (code === "en" || code === "ru" || code === "ja") return code;
  }
  return languages.length ? "en" : "zh-CN";
}

function resolveSystemLanguage(preference: Language) {
  const browser = typeof window !== "undefined" ? window.navigator : undefined;
  return resolveLanguage(preference, browser?.languages?.length ? browser.languages : browser?.language ? [browser.language] : []);
}

const initial = parseLanguage(readStoredValue(storageKey, null));
let current = { preference: initial, locale: resolveSystemLanguage(initial) };
const listeners = new Set<() => void>();

function apply(preference: Language) {
  const locale = resolveSystemLanguage(preference);
  if (current.locale === locale && current.preference === preference) return;
  current = { preference, locale };
  listeners.forEach(listener => listener());
}

export function selectLanguage(preference: Language) {
  apply(preference);
  return writeStoredValue(storageKey, preference);
}

export function watchLanguage() {
  return watchStoredValue(storageKey, value => apply(parseLanguage(value)));
}

function followSystem() {
  if (current.preference === "system") apply("system");
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) window.addEventListener("languagechange", followSystem);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("languagechange", followSystem);
  };
}

const snapshot = () => current;
export function useLanguage() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function onLocaleChange(listener: () => void) {
  let locale = current.locale;
  return subscribe(() => {
    if (locale === current.locale) return;
    locale = current.locale;
    listener();
  });
}

export function getLocale() {
  return current.locale;
}

// Keep cached/filter values stable. Translate these keys only when displaying them.
export function mark<T extends string>(source: T): T {
  return source;
}

export function listSeparator() {
  return current.locale === "zh-CN" || current.locale === "ja" ? "、" : ", ";
}

// Source text is the fallback. Interpolate once so values such as file names,
// host names and shell output are never interpreted as translation templates.
function lookup(source: string): string {
  const { locale } = current;
  if (locale === "zh-CN") return source;
  const translation = catalogs[locale][source];
  return typeof translation === "string" && translation ? translation : source;
}

export function tr(source: string, ...values: unknown[]): string {
  const text = lookup(source);
  if (!values.length) return text;
  return text.replace(/\{(\d+)\}/g, (match, i) => i < values.length ? String(values[i]) : match);
}

export function trNode(source: string, ...values: ReactNode[]) {
  return lookup(source).split(/\{(\d+)\}/g).map((part, i) => i % 2
    ? createElement(Fragment, { key: i }, values[Number(part)]) : part);
}

// Only use this at display boundaries for known application messages. Keep
// server-provided names, logs, files, protocol comparisons and user data raw.
export function localizeMessage(source: string): string {
  if (current.locale === "zh-CN") return source;
  return translateNative(source, tr);
}
