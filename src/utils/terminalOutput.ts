import { tr } from "../i18n";
export const MAX_TERMINAL_HISTORY = 512 * 1024;

/** Output is a stream, not application layout state. Only mounted terminals
 * receive live chunks; a bounded tail is retained for remounting a panel. */
export class TerminalOutput {
  private tail = "";
  private truncated = false;
  private listeners = new Set<(chunk: string) => void>();

  constructor(
    initial = "",
    private readonly limit = MAX_TERMINAL_HISTORY,
  ) {
    this.append(initial);
  }

  append(chunk: string): this {
    this.tail += chunk;
    if (this.tail.length > this.limit) {
      const overflow = this.tail.length - this.limit;
      const newline = this.tail.indexOf("\n", overflow);
      let start = newline >= 0 ? newline + 1 : overflow;
      if (start > 0 && /[\uDC00-\uDFFF]/.test(this.tail[start] ?? "")) start++;
      this.tail = this.tail.slice(start);
      this.truncated = true;
    }
    for (const listener of this.listeners) listener(chunk);
    return this;
  }

  snapshot() {
    return (
      (this.truncated ? "\u001b[0m\r\n" + tr("[较早的终端输出已省略]") + "\r\n" : "") +
      this.tail
    );
  }

  subscribe(listener: (chunk: string) => void) {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }
}
