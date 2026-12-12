// Drive the actual event handlers and effects without a browser or SSH server.
const slots: unknown[] = [];
const effectDeps = new Map<number, readonly unknown[]>();
const cleanups = new Map<number, () => void>();
let cursor = 0;
let changed = false;
let effects: (() => void)[] = [];

function sameDeps(previous: readonly unknown[] | undefined, next: readonly unknown[]) {
  return previous !== undefined && previous.length === next.length &&
    next.every((value, index) => Object.is(value, previous[index]));
}

export const hookDriver = {
  react: {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (update: unknown) => {
        const next = typeof update === "function" ? update(slots[index]) : update;
        if (!Object.is(slots[index], next)) changed = true;
        slots[index] = next;
      }];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    useMemo<T>(create: () => T, deps: readonly unknown[]) {
      const index = cursor++;
      const previous = slots[index] as { value: T; deps: readonly unknown[] } | undefined;
      if (previous && sameDeps(previous.deps, deps)) return previous.value;
      const value = create();
      slots[index] = { value, deps };
      return value;
    },
    useCallback<T>(value: T, deps: readonly unknown[]) {
      const index = cursor++;
      const previous = slots[index] as { value: T; deps: readonly unknown[] } | undefined;
      if (!previous || !sameDeps(previous.deps, deps)) slots[index] = { value, deps };
      return (slots[index] as { value: T }).value;
    },
    useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
      const index = cursor++;
      if (sameDeps(effectDeps.get(index), deps)) return;
      effectDeps.set(index, deps);
      effects.push(() => {
        cleanups.get(index)?.();
        cleanups.delete(index);
        const cleanup = effect();
        if (cleanup) cleanups.set(index, cleanup);
      });
    },
  },
  render<T>(run: () => T): T {
    for (let iteration = 0; iteration < 20; iteration++) {
      cursor = 0;
      changed = false;
      effects = [];
      const output = run();
      effects.forEach((effect) => effect());
      if (!changed) return output;
    }
    throw new Error("Hook driver did not settle");
  },
  reset() {
    cleanups.forEach((cleanup) => cleanup());
    cleanups.clear();
    effectDeps.clear();
    slots.length = 0;
  },
};
