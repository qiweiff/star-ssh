import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const sourceDir = fileURLToPath(new URL("../src/", import.meta.url));
const componentTitles = new Set([
  "Alert", "Card", "Card.Meta", "Descriptions", "Drawer", "List.Item.Meta", "Modal",
  "Popconfirm", "Popover", "Result", "Statistic", "Table", "Table.Column", "Table.ColumnGroup", "Tooltip",
]);

function nativeTitles(file, tree, checker) {
  let needsTypes = false;
  const imports = new Map();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const module = statement.moduleSpecifier.text;
    if (module !== "antd" && module !== "lucide-react") continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) imports.set(item.name.text, (item.propertyName ?? item.name).text);
    } else if (bindings) imports.set(bindings.name.text, "");
  }
  const violations = [];
  function report(node) {
    const { line } = tree.getLineAndCharacterOfPosition(node.getStart());
    violations.push(`${file}:${line + 1} ${node.getText().split(/\r?\n/)[0]}`);
  }
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const [name, ...members] = node.tagName.getText().split(".");
      const imported = imports.get(name);
      const component = [imported, ...members].filter(Boolean).join(".");
      if (name === "title" && ts.findAncestor(node.parent, (parent) =>
        ts.isJsxElement(parent) && parent.openingElement.tagName.getText() === "svg",
      )) report(node.tagName);
      if (/^[a-z]/.test(name) || (imported !== undefined && !componentTitles.has(component))) {
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr) && attr.name.getText() === "title") report(attr);
          if (ts.isJsxSpreadAttribute(attr) && ts.isObjectLiteralExpression(attr.expression)) {
            for (const prop of attr.expression.properties) if (prop.name?.text === "title") report(prop);
          }
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "setAttribute" && node.arguments[0]?.text === "title" &&
        file !== join("components", "GeneratedTitleTooltip.tsx")) report(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left;
      if ((ts.isPropertyAccessExpression(left) && left.name.text === "title") ||
          (ts.isElementAccessExpression(left) && left.argumentExpression.text === "title")) {
        if (!checker) needsTypes = true;
        const property = checker?.getTypeAtLocation(left.expression).getProperty("title");
        if (property?.declarations?.some((decl) =>
          decl.parent.name?.text === "HTMLElement" && decl.getSourceFile().fileName.endsWith("lib.dom.d.ts"),
        )) report(left);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  // Most files only need the JSX scan. Resolve DOM vs. model/document titles
  // only in files that actually assign to a title property.
  if (needsTypes) {
    const config = ts.readConfigFile(join(sourceDir, "../tsconfig.json"), ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, join(sourceDir, ".."));
    const program = ts.createProgram([tree.fileName], { ...options, allowJs: true });
    return nativeTitles(file, program.getSourceFile(tree.fileName), program.getTypeChecker());
  }
  return violations;
}

it("uses themed tooltips for hover text on elements and controls", () => {
  const files = readdirSync(sourceDir, { recursive: true }).filter((file) =>
    /\.[jt]sx?$/.test(file) && !/\.test\.[jt]sx?$/.test(file),
  );
  const violations = files.flatMap((file) => {
    const path = join(sourceDir, file);
    return nativeTitles(file, ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true));
  });
  expect(violations, "Wrap the trigger in an Ant Design Tooltip for hover text.").toEqual([]);
}, 20000);
