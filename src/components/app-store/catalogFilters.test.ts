import { expect, it } from "vitest";
import { localizeMessage, selectLanguage } from "../../i18n";
import { cardBadge, emptyFilters, filterCatalog } from "./catalogFilters";
import type { StoreApp } from "./store";

const apps: StoreApp[] = [
  { id: "nginx", name: "Nginx", description: "反向代理", releases: [] },
  { id: "compose-redis", name: "Redis", description: "缓存和 RDB 快照", releases: [],
    compose: { database: "redis", image: "redis", port: 6379, tag: "7", dataPath: "/data", environment: {}, digest: "" } },
  { id: "tool-demo", name: "Demo CLI", description: "管理缓存", releases: [] },
];
const states = {
  nginx: { installed: true, label: "运行中" },
  "compose-redis": { installed: false, label: "等待 Docker" },
  "tool-demo": { installed: true, label: "已安装" },
};

it("keeps selected categories, methods and statuses when switching languages", () => {
  const filters = { query: "", category: "网站服务", method: "原生安装", status: "运行中" };
  try {
    for (const locale of ["en", "ru", "ja", "zh-CN"] as const) {
      selectLanguage(locale);
      const result = filterCatalog(apps, states, filters, true);
      expect(result.matches).toBe(1);
      expect(result.cards[0].meta).toBe([filters.category, filters.method].map(localizeMessage).join(" · "));
      expect(result.statuses.has(filters.status)).toBe(true);
      expect(cardBadge({ error: "offline", color: "default" }).label).toBe("检测失败");
    }
  } finally {
    selectLanguage("system");
  }
});

it("matches all search terms across fields while keeping hidden installers mounted in catalog order", () => {
  const result = filterCatalog(apps, states, { ...emptyFilters, query: "  rEdIs   数据库 快照 " }, false);
  expect(result.cards.map(c => c.app.id)).toEqual(apps.map(app => app.id));
  expect(result.cards.map(c => c.hidden)).toEqual([true, false, true]);
  expect(result.matches).toBe(1);
  expect(result.installedCount).toBe(2);
  expect([...result.categories]).toEqual(["网站服务", "数据库", "命令行工具"]);
  expect([...result.methods]).toEqual(["原生安装", "Docker Compose"]);
  expect([...result.statuses]).toEqual(["运行中", "等待 Docker", "已安装"]);
});

it("combines filters with the selected tab and follows status changes", () => {
  const filters = { query: "缓存", category: "数据库", method: "Docker Compose", status: "等待 Docker" };
  expect(filterCatalog(apps, states, filters, false).matches).toBe(1);
  expect(filterCatalog(apps, states, filters, true).matches).toBe(0);
  const installed = { ...states, "compose-redis": { installed: true, label: "运行中" } };
  expect(filterCatalog(apps, installed, filters, false).matches).toBe(0);
  expect(filterCatalog(apps, installed, { ...filters, status: "运行中" }, true).matches).toBe(1);
  expect(filterCatalog(apps, installed, emptyFilters, true).matches).toBe(3);
});

it("filters by the failed probe instead of the cached running status", () => {
  const cached = { label: "运行中", color: "success" } as const;
  const failed = { ...cached, error: "刷新失败" };
  const badge = cardBadge(failed);
  expect(badge).toEqual({ label: "检测失败", color: "error" });
  const current = { ...states, nginx: { installed: true, label: badge.label } };
  expect(filterCatalog(apps, current, { ...emptyFilters, status: "检测失败" }, true).matches).toBe(1);
  expect(filterCatalog(apps, current, { ...emptyFilters, status: "运行中" }, true).matches).toBe(0);
  expect(cardBadge({ ...failed, busyLabel: "切换中" })).toEqual({ label: "切换中", color: "processing" });
  expect(cardBadge(cached)).toEqual(cached);
});

it("supports offline searches and waits only for relevant status probes", () => {
  const native = { ...emptyFilters, method: "原生安装" };
  expect(filterCatalog(apps, {}, native, false)).toMatchObject({ matches: 2, pending: false });
  expect(filterCatalog(apps, {}, native, true)).toMatchObject({ matches: 0, pending: true });
  const partial = { nginx: states.nginx, "tool-demo": states["tool-demo"] };
  expect(filterCatalog(apps, partial, native, true)).toMatchObject({ matches: 2, pending: false });
  expect(filterCatalog(apps, partial, { ...emptyFilters, query: "无法匹配" }, true).pending).toBe(false);
});
