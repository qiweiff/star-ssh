import { tr } from "../../i18n";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { App } from "antd";
import { useScopedModal } from "../../utils/tabScopedModal";
import type { CardState } from "./catalogFilters";
import type { StoreApp } from "./store";

export type StoreMenuState = {
  apps: StoreApp[];
  states: Record<string, CardState>;
  current?: string;
  installing?: string;
  pending: boolean;
  failed: boolean;
  manage: (id?: string) => void;
};

type Guard = { busy: boolean };
type StoreMenuBridge = {
  preview: boolean;
  invalidate: boolean;
  report: (state?: StoreMenuState) => void;
  guards: Set<Guard>;
};

export const StoreMenuContext = createContext<StoreMenuBridge | null>(null);

// Menu navigation can replace the current manager without clicking its Back button.
export function useStoreMenuGuard(busy: boolean, dirty = false) {
  const guards = useContext(StoreMenuContext)?.guards;
  useLayoutEffect(() => {
    if (!guards || (!busy && !dirty)) return;
    const guard = { busy };
    guards.add(guard);
    return () => { guards.delete(guard); };
  }, [guards, busy, dirty]);
}

export function canOpenShortcut(state: StoreMenuState | undefined, id: string) {
  const card = state?.states[id];
  return !!card?.installed && !!card.manageable && !card.loading && !state?.installing && !card.failed && !!state?.apps.some(a => a.id === id);
}

export function useWorkspaceStore(preview: boolean, invalidate: boolean) {
  const { message } = App.useApp();
  const modal = useScopedModal();
  const [state, report] = useState<StoreMenuState>();
  const [guards] = useState(() => new Set<Guard>());
  const bridge = useMemo(() => ({ preview, invalidate, report, guards }), [preview, invalidate, guards]);
  const latest = useRef(state);
  useLayoutEffect(() => { latest.current = state; }, [state]);

  function enter(id: string | undefined, show: () => void) {
    if (state?.current === id) return show();
    const busy = () => [...guards].some(guard => guard.busy);
    const select = () => {
      const now = latest.current;
      if (busy()) {
        message.warning(tr("请等待当前应用操作完成后再切换。"));
        return;
      }
      if (now?.current !== state?.current || (id && !canOpenShortcut(now, id))) {
        message.warning(tr("应用状态已变化，请刷新后重试。"));
        return;
      }
      now?.manage(id);
      show();
    };
    if (guards.size && !busy()) {
      modal.confirm({ title: tr("放弃尚未应用的更改？"), content: tr("切换后会丢失当前草稿，服务器配置不变。"),
        okText: tr("放弃更改"), okButtonProps: { danger: true }, cancelText: tr("继续编辑"), onOk: select });
    } else select();
  }

  return { state, bridge, enter };
}
