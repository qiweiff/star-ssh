import { describe, expect, it } from "vitest";
import { TerminalOutput } from "./terminalOutput";

describe("terminal output stream", () => {
  it("delivers every live chunk but bounds retained history", () => {
    const output = new TerminalOutput("", 64);
    let received = "";
    output.subscribe((chunk) => {
      received += chunk;
    });
    for (let i = 0; i < 100; i++) output.append(`line ${i}\n`);
    expect(received).toContain("line 0\n");
    expect(output.snapshot()).not.toContain("line 0\n");
    expect(output.snapshot()).toContain("line 99\n");
    expect(output.snapshot().length).toBeLessThan(120);
  });
  it("replays history to remounted consumers and stops disposed consumers", () => {
    const output = new TerminalOutput("initial");
    const chunks: string[] = [];
    const dispose = output.subscribe((chunk) => chunks.push(chunk));
    output.append("next");
    dispose();
    output.append("later");
    expect(chunks).toEqual(["initial", "next"]);
    output.subscribe((chunk) => expect(chunk).toBe("initialnextlater"));
  });
});
