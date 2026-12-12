import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "postcss";
import { expect, it } from "vitest";
import { defaultTheme } from "../src/theme/palettes";

const sourceDir = fileURLToPath(new URL("../src/", import.meta.url));
const sourceFiles = readdirSync(sourceDir, { recursive: true });
const cssFiles = sourceFiles.filter((file) => file.endsWith(".css"));

it("defines each selector's properties once within the same cascade conditions", () => {
  const definitions = new Map();
  const duplicates = [];
  for (const file of cssFiles) {
    const source = readFileSync(join(sourceDir, file), "utf8");
    const scope = file.endsWith(".module.css") ? file : "global";
    parse(source, { from: file }).walkRules((rule) => {
      const conditions = [scope];
      for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
        if (parent.type === "atrule") conditions.push(`@${parent.name} ${parent.params}`);
        if (parent.type === "rule") conditions.push(parent.selector);
      }

      for (const selector of rule.selectors) {
        for (const decl of rule.nodes) {
          if (decl.type !== "decl") continue;
          const key = JSON.stringify([conditions, selector, decl.prop]);
          const location = `${file}:${decl.source?.start?.line}`;
          const previous = definitions.get(key);
          if (previous) duplicates.push(`${selector} { ${decl.prop} } in ${previous} and ${location}`);
          definitions.set(key, location);
        }
      }
    });
  }

  expect(duplicates).toEqual([]);
});

it("keeps component colors in the theme and avoids forced paint overrides", () => {
  const violations = [];
  const defined = new Set(Object.keys(defaultTheme.css));
  const referenced = new Set();
  const literalColor = /#[\da-f]{3,8}\b|\b(?:rgb|hsl|hwb|lab|lch|oklab|oklch)a?\(/i;
  const literalPaintProp = /\b(?:color\w*|\w*Color|background\w*|foreground|fill|stroke)\s*[:=]\s*\{?\s*["'](?:#[\da-f]{3,8}\b|(?:rgb|hsl)a?\()/i;
  for (const file of cssFiles) {
    parse(readFileSync(join(sourceDir, file), "utf8"), { from: file }).walkDecls((decl) => {
      if (decl.prop.startsWith("--app-")) defined.add(decl.prop);
      for (const [, token] of decl.value.matchAll(/var\((--app-[\w-]+)/g)) referenced.add(token);
      if (literalColor.test(decl.value) || (decl.important && /color|background|border|outline|shadow/.test(decl.prop))) {
        violations.push(`${file}:${decl.source.start.line} ${decl.toString()}`);
      }
    });
  }
  const components = sourceFiles.filter((file) =>
    /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && file !== join("theme", "palettes.ts"),
  );
  for (const file of components) {
    const lines = readFileSync(join(sourceDir, file), "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (literalPaintProp.test(line)) violations.push(`${file}:${index + 1} ${line.trim()}`);
    });
  }
  expect(violations).toEqual([]);
  expect([...referenced].filter((token) => !defined.has(token))).toEqual([]);
});

it("routes keyboard focus on dangerous buttons to the danger color", () => {
  const base = parse(readFileSync(join(sourceDir, "styles", "base.css"), "utf8"));
  let dangerFocus;
  let buttonOutline;
  base.walkRules((rule) => {
    if (rule.selectors.includes(".ant-btn-color-dangerous")) {
      rule.walkDecls("--app-control-focus", (decl) => { dangerFocus = decl.value; });
    }
    if (rule.selectors.some((selector) => selector.includes(".ant-btn:") && selector.includes(":focus-visible"))) {
      rule.walkDecls("outline", (decl) => { buttonOutline = decl.value; });
    }
  });
  expect(dangerFocus).toBe("var(--app-danger)");
  expect(buttonOutline).toContain("var(--app-control-focus,");
});
