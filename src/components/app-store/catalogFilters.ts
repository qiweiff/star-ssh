import { localizeMessage, mark } from "../../i18n";
import { syncId } from "./compose/model";
import { definition } from "./registry";
import type { StoreApp } from "./store";

export type CardState = { installed: boolean; label?: string; manageable?: boolean; loading?: boolean; failed?: boolean };
export const emptyFilters = { query: "", category: "", method: "", status: "" };

export function cardBadge({ busyLabel, error, label, color }: {
  busyLabel?: string;
  error?: string;
  label?: string;
  color: "default" | "success" | "warning" | "error";
}) {
  if (busyLabel) return { label: busyLabel, color: "processing" };
  // A failed refresh keeps the last snapshot, but its status is no longer current.
  if (error) return { label: mark("检测失败"), color: "error" };
  return { label, color };
}

function categoryOf(app: StoreApp) {
  if (!app.compose) return definition(app.id).category;
  if (app.compose.database) return mark("数据库");
  return app.id === syncId ? mark("配置同步") : mark("容器应用");
}

export function filterCatalog(apps: StoreApp[], states: Record<string, CardState>, filters: typeof emptyFilters, installedOnly: boolean) {
  const terms = filters.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const categories = new Set<string>();
  const methods = new Set<string>();
  const statuses = new Set<string>();
  let installedCount = 0;
  let matches = 0;
  let pending = false;

  // Derive options from the full catalog so a search never hides other choices.
  const cards = apps.map(app => {
    const category = categoryOf(app);
    const method = app.compose ? "Docker Compose" : mark("原生安装");
    const meta = `${localizeMessage(category)} · ${localizeMessage(method)}`;
    const state = states[app.id];
    categories.add(category);
    methods.add(method);
    if (state?.label) statuses.add(state.label);
    if (state?.installed) installedCount++;

    const text = [app.name, app.id, meta, localizeMessage(app.description), app.description].join(" ").toLowerCase();
    const candidate = (!filters.category || category === filters.category)
      && (!filters.method || method === filters.method)
      && terms.every(term => text.includes(term));
    if (candidate && (installedOnly || filters.status) && !state?.label) pending = true;
    const visible = candidate && (!installedOnly || !!state?.installed)
      && (!filters.status || state?.label === filters.status);
    if (visible) matches++;
    return { app, meta, hidden: !visible };
  });
  return { cards, installedCount, matches, pending, categories, methods, statuses };
}
