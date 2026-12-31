import { afterEach, expect, it, vi } from "vitest";
import type { StoreApp } from "../components/app-store/store";
import { canOpenShortcut, type StoreMenuState } from "../components/app-store/storeMenu";
import type { ConnectionPayload } from "../types";
import { appKey, changeMenuDraft, defaultMenu, menuFor, menuPages, normalizeMenu, saveMenu, serverMenuScope, splitMenu } from "./menuPreferences";

const app = (id: StoreApp["id"]): StoreApp => ({ id, name: id, releases: [], description: "" });

afterEach(() => vi.unstubAllGlobals());

it("only opens an installed, manageable app with current status in the active catalog", () => {
  const state: StoreMenuState = { apps: [app("frp")], pending: false, failed: false, manage: vi.fn(),
    states: { frp: { installed: true, manageable: true } } };
  expect(canOpenShortcut(state, "frp")).toBe(true);
  expect(canOpenShortcut(undefined, "frp")).toBe(false);
  expect(canOpenShortcut({ ...state, apps: [] }, "frp")).toBe(false);
  expect(canOpenShortcut({ ...state, installing: "xray" }, "frp")).toBe(false);
  for (const patch of [{ installed: false }, { loading: true }, { failed: true }, { manageable: false }]) {
    expect(canOpenShortcut({ ...state, states: { frp: { ...state.states.frp, ...patch } } }, "frp")).toBe(false);
  }
});

it("keeps the split workspace first and puts every other page in exactly one place", () => {
  const { primary, more } = splitMenu(defaultMenu, []);
  expect(primary).toEqual(["workspace", "overview", "app-store", "site-certs", "docker", "system"]);
  expect(more).toEqual(["processes", "programs", "clusters", "port-forwards"]);
  expect([...primary, ...more].sort()).toEqual([...menuPages].sort());
  expect(splitMenu(["workspace"], []).more).toEqual(menuPages.slice(1));
});

it("filters inherited app pins per host without changing the default order or duplicating Docker", () => {
  const pinned = normalizeMenu(["app:compose-redis", "overview", "docker", "app:frp", "app:compose-redis"]);
  const web = [app("docker"), app("frp"), app("nginx"), app("compose-redis")];
  const db = [app("compose-mysql"), app("tool-example")];
  expect(splitMenu(pinned, web)).toMatchObject({
    primary: ["workspace", "app:compose-redis", "overview", "docker", "app:frp"], apps: [app("nginx")],
  });
  expect(splitMenu(pinned, db)).toMatchObject({ primary: ["workspace", "overview", "docker"], apps: db });
  expect(splitMenu(pinned, []).primary).toEqual(["workspace", "overview", "docker"]);
  expect(splitMenu(pinned, web).primary[1]).toBe("app:compose-redis");
  expect(appKey("docker")).toBe("docker");
  expect(splitMenu(["workspace"], web).more).toContain("docker");
  expect(splitMenu(["workspace"], web).apps).not.toContainEqual(app("docker"));
});

it("accepts new catalog tools and Compose templates and discards invalid saved entries", () => {
  const keys = ["app:tool-example", "app:compose-postgres", "app:nginx", "app:xray"];
  expect(normalizeMenu([...keys, "workspace", ...keys, 0, null, "__proto__", "app:docker", "app:constructor",
    "app:tool-../demo", "app:compose-", "system", "app:unknown"])).toEqual(["workspace", ...keys, "system"]);
  for (const invalid of [null, "workspace", [], ["old-page"]]) expect(normalizeMenu(invalid)).toEqual(defaultMenu);
});

it("stores the ordered IDs only, and tolerates a WebView that cannot persist preferences", () => {
  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { setItem });
  expect(saveMenu(["workspace", "app:compose-redis", "docker"])).toBe(true);
  expect(setItem).toHaveBeenCalledWith("star-ssh:v1:workspace-menu", '["workspace","app:compose-redis","docker"]');
  setItem.mockImplementation(() => { throw new Error("quota"); });
  expect(saveMenu(defaultMenu)).toBe(false);
});

it("uses stable saved IDs across tabs and renames, with endpoint and account isolation for temporary logins", () => {
  const connection = { username: "ops", host: "WEB.Example.com", port: 22, password: "secret" } as ConnectionPayload;
  const saved = { id: "tab-a", connection: { ...connection, name: "web", id: "one" } };
  const first = serverMenuScope(saved);
  expect(serverMenuScope({ id: "tab-b", connection: { ...saved.connection, name: "new name" } })).toBe(first);
  expect(serverMenuScope({ id: "tab-c", connectionId: "one" })).toBe(first);
  expect(serverMenuScope({ ...saved, connection: { ...saved.connection, id: "two" } })).not.toBe(first);
  const temp = (patch: Partial<ConnectionPayload>) => serverMenuScope({ id: "tab-d", connection: { ...connection, ...patch } });
  expect(temp({})).not.toContain("secret");
  expect(temp({ host: "web.example.com", password: "changed" })).toBe(temp({}));
  expect(new Set([first, temp({}), temp({ username: "root" }), temp({ port: 2222 }), temp({ host: "db" })]).size).toBe(5);
});

it("overrides only one server, restores live inheritance and resets the default independently", () => {
  const setItem = vi.fn();
  const removeItem = vi.fn();
  vi.stubGlobal("localStorage", { setItem, removeItem, getItem: () => null });
  saveMenu(["workspace", "app:compose-redis", "docker"]);
  const web = "connection:web", db = "connection:db";
  expect(menuFor(web)).toBe(menuFor());
  expect(menuFor(db)).toBe(menuFor());
  saveMenu(["workspace", "site-certs"], web);
  expect(setItem).toHaveBeenLastCalledWith("star-ssh:v1:workspace-menu:connection:web", '["workspace","site-certs"]');
  saveMenu(["workspace", "clusters"]);
  expect(menuFor(web)).toEqual(["workspace", "site-certs"]);
  expect(menuFor(db)).toEqual(["workspace", "clusters"]);
  saveMenu(undefined, web);
  expect(removeItem).toHaveBeenCalledWith("star-ssh:v1:workspace-menu:connection:web");
  expect(menuFor(web)).toBe(menuFor());
  saveMenu(["workspace", "system"], db);
  saveMenu(undefined);
  expect(menuFor(web)).toBe(defaultMenu);
  expect(menuFor(db)).toEqual(["workspace", "system"]);
});

it("keeps inheritance when an edit is undone and preserves explicit resets even if the two orders coincide", () => {
  const inherited = defaultMenu;
  const custom = [...defaultMenu];
  const changed = changeMenuDraft(undefined, inherited, inherited, [...defaultMenu, "clusters"]);
  expect(changeMenuDraft(changed, inherited, inherited, [...defaultMenu])).toBeUndefined();
  expect(changeMenuDraft(undefined, custom, inherited, [...defaultMenu])).toBeUndefined();
  const reset = changeMenuDraft(undefined, custom, inherited);
  expect(reset).toEqual({ original: custom, reset: true });
  const moved = changeMenuDraft(reset, custom, inherited, ["workspace", "docker"]);
  expect(changeMenuDraft(moved, custom, inherited, [...defaultMenu])).toEqual(reset);
  const plusOne = [...defaultMenu, "clusters" as const];
  const different = changeMenuDraft(undefined, plusOne, inherited);
  const backToCustom = changeMenuDraft(different, plusOne, inherited, [...plusOne]);
  expect(changeMenuDraft(backToCustom, plusOne, inherited, [...inherited])).toEqual(different);
});

it("reads the existing default and tolerates invalid or missing overrides on startup", async () => {
  vi.resetModules();
  const stored = new Map([
    ["star-ssh:v1:workspace-menu", '["workspace","processes"]'],
    ["star-ssh:v1:workspace-menu:connection:bad", '["removed"]'],
    ["star-ssh:v1:workspace-menu:connection:corrupt", "{"],
    ["star-ssh:v1:workspace-menu:connection:good", '["workspace","app:frp"]'],
  ]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) });
  const fresh = await import("./menuPreferences");
  expect(fresh.menuFor()).toEqual(["workspace", "processes"]);
  for (const id of ["bad", "corrupt", "missing"]) expect(fresh.menuFor(`connection:${id}`)).toBe(fresh.menuFor());
  expect(fresh.menuFor("connection:good")).toEqual(["workspace", "app:frp"]);
});
