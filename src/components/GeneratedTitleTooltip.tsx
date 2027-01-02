import { theme, Tooltip } from "antd";
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useState, type Ref } from "react";

const hintAttribute = "data-workbench-tooltip";
const nativeTitleSelector = '[title]:not([title=""])';
type Hint = { element: Element; text: string };

// Form labels, Select options and ellipsis cells can acquire titles inside Ant's
// own render tree, including dropdowns and dialogs portalled outside #root.
function observeTitles(root: HTMLElement, refresh: () => void) {
  function collect(node: Node, candidates: Set<Element>) {
    if (!(node instanceof Element)) return;
    if (node.matches(nativeTitleSelector)) candidates.add(node);
    if (node.firstElementChild) {
      node.querySelectorAll(nativeTitleSelector).forEach((child) => candidates.add(child));
    }
  }

  function convert(candidates: Set<Element>) {
    for (const element of candidates) {
      const text = element.getAttribute("title");
      if (text) {
        element.setAttribute(hintAttribute, text);
        // An empty title blocks inheritance and lets us observe a later removal.
        element.setAttribute("title", "");
      } else {
        element.removeAttribute(hintAttribute);
      }
    }
  }

  const initial = new Set<Element>();
  collect(root, initial);
  convert(initial);
  const observer = new MutationObserver((records) => {
    const candidates = new Set<Element>();
    for (const record of records) {
      if (record.attributeName === "title") candidates.add(record.target as Element);
      else if (record.type === "childList") record.addedNodes.forEach((node) => collect(node, candidates));
    }
    convert(candidates);
    observer.takeRecords(); // Discard our own writes of the empty title.
    refresh();
  });
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["title", "aria-describedby", "aria-expanded", "hidden"] });
  return () => {
    observer.disconnect();
    root.querySelectorAll(`[${hintAttribute}]`).forEach((element) => {
      if (element.getAttribute("title") === "") element.setAttribute("title", element.getAttribute(hintAttribute)!);
      element.removeAttribute(hintAttribute);
    });
  };
}

// Give Tooltip its real positioning target without inserting a wrapper in a
// table, label or virtual list owned by another component.
function ExistingElement({ element, ref }: { element: Element; ref?: Ref<Element> }) {
  useImperativeHandle(ref, () => element, [element]);
  return null;
}

// Render in the body to escape clipped lists, above the dialog or popup that
// owns the trigger. Ordinary page content uses Tooltip's theme default.
function popupZIndex(element: Element, base: number) {
  let highest = base - 1;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const zIndex = Number.parseInt(getComputedStyle(node).zIndex, 10);
    if (zIndex > highest) highest = zIndex;
  }
  return highest >= base ? highest + 1 : undefined;
}

// Ant repeats each Select label as a title. When the menu opens upwards,
// the trigger's tooltip can cover the very option the user wants to click.
function selectHintIsRedundant(element: Element, text: string) {
  const trigger = element.matches(".ant-select-content, .ant-select-content-value");
  if (trigger && element.closest(".ant-select-open")) return true;
  const label = trigger ? element : element.matches(".ant-select-item-option")
    ? element.querySelector(".ant-select-item-option-content") : null;
  return label && label.textContent === text && label.scrollWidth <= label.clientWidth;
}

export function GeneratedTitleTooltip() {
  const [hint, setHint] = useState<Hint | null>(null);
  const { token } = theme.useToken();
  const id = useId();
  useEffect(() => {
    let origin: Element | null = null;
    let pending: Hint | null = null;
    let timer: number | undefined;

    function refresh() {
      const element = origin?.isConnected ? origin.closest("[title]") : null;
      const text = element?.getAttribute(hintAttribute);
      const next = element && text && !origin?.closest(".ant-tooltip-open, [hidden]") && !selectHintIsRedundant(element, text)
        ? { element, text } : null;
      if (pending?.element === next?.element && pending?.text === next?.text) return;
      window.clearTimeout(timer);
      pending = next;
      setHint(null);
      if (next) timer = window.setTimeout(() => setHint(next), 100);
    }
    function track(target: EventTarget | null) {
      if (target instanceof Element && target.closest(".ant-tooltip")?.contains(document.getElementById(id))) return;
      origin = target instanceof Element ? target : null;
      refresh();
    }
    const enter = (event: Event) => track(event.target);
    const leave = (event: PointerEvent | FocusEvent) => track(event.relatedTarget);
    const dismiss = () => track(null);
    const keydown = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    const stopObserving = observeTitles(document.body, refresh);
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    document.addEventListener("pointerover", enter, options);
    document.addEventListener("pointerout", leave, options);
    document.addEventListener("focusin", enter, options);
    document.addEventListener("focusout", leave, options);
    document.addEventListener("keydown", keydown, options);
    window.addEventListener("blur", dismiss, options);
    return () => {
      listeners.abort();
      window.clearTimeout(timer);
      stopObserving();
    };
  }, [id]);

  useLayoutEffect(() => {
    if (!hint) return;
    const { element } = hint;
    const descriptions = () => (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    element.setAttribute("aria-describedby", [...descriptions(), id].join(" "));
    return () => {
      const others = descriptions().filter((value) => value !== id);
      if (others.length) element.setAttribute("aria-describedby", others.join(" "));
      else element.removeAttribute("aria-describedby");
    };
  }, [hint, id]);

  return hint && (
    <Tooltip
      id={id}
      title={hint.text}
      open
      trigger={[]}
      zIndex={popupZIndex(hint.element, token.zIndexPopupBase)}
    >
      <ExistingElement element={hint.element} />
    </Tooltip>
  );
}
