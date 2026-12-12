import { App as AntApp, Modal } from "antd";
import type { HookAPI } from "antd/es/modal/useModal";
import type { ModalFuncProps, ModalProps } from "antd/es/modal/interface";
import {
  createContext,
  useContext,
  useMemo,
} from "react";

/**
 * 标签页作用域弹窗：
 *
 * antd Modal 默认渲染到 document.body，蒙版 position: fixed 覆盖整个视口，
 * 导致某个标签页内打开弹窗时，其他标签页也无法操作。
 *
 * 工作区通过 Provider 提供独立的弹窗层（.workspace-modal-layer）。
 * 弹窗层覆盖当前标签页，独立于工作区的网格布局。
 *
 * 未处于 Provider 内时回退到 document.body（渲染到 body，全屏遮挡）。
 */

type ModalContainerGetter = () => HTMLElement | null;

const fallbackGetContainer: ModalContainerGetter = () => null;

const WorkspaceContainerContext = createContext<ModalContainerGetter>(
  fallbackGetContainer,
);

export const WorkspaceContainerProvider = WorkspaceContainerContext.Provider;

function useContainerProp(): Pick<ModalProps, "getContainer"> {
  const getContainer = useContext(WorkspaceContainerContext);
  return useMemo(
    () => ({
      getContainer: () => getContainer() ?? document.body,
    }),
    [getContainer],
  );
}

export function ScopedModal({ children, ...restProps }: ModalProps) {
  const containerProp = useContainerProp();
  return (
    <Modal {...containerProp} {...restProps}>
      {children}
    </Modal>
  );
}

const scopedMethodNames = [
  "confirm",
  "info",
  "success",
  "error",
  "warning",
] as const;

export function useScopedModal(): HookAPI {
  const { modal } = AntApp.useApp();
  const containerProp = useContainerProp();
  return useMemo(() => {
    const scoped = { ...modal } as HookAPI;
    for (const name of scopedMethodNames) {
      const original = modal[name];
      scoped[name] = ((config: ModalFuncProps) =>
        original({ ...containerProp, ...config })) as never;
    }
    return scoped;
  }, [modal, containerProp]);
}
