import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

const sync = process.argv.includes("--sync");
const messages = new Set();
const problems = [];
const read = file => readFileSync(file, "utf8");
const slots = s => [...s.matchAll(/\{(\d+)\}/g)].map(m => Number(m[1])).sort((a, b) => a - b);
const isTranslation = node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
  ["tr", "trNode", "mark"].includes(node.expression.text);

// Protocol values are compared before an error is presented to the user.
const protocol = {
  "src/components/SiteCertsPanel.tsx": ["网站配置已更新", "证书", "私钥"],
  "src/hooks/useConnectionManager.ts": ["连接草稿版本已过期"],
};

function visitFile(file) {
  const text = read(file);
  if (!/\p{Script=Han}|\b(?:tr|trNode|mark)\(/u.test(text)) return;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(node) {
    const report = problem => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      problems.push(`${file}:${line + 1} ${problem}`);
    };
    if (isTranslation(node)) {
      const [key, ...args] = node.arguments;
      if (!key || !ts.isStringLiteralLike(key) || !key.text.trim()) {
        report("Expected a non-empty literal translation key");
      } else {
        messages.add(key.text);
        const indexes = new Set(slots(key.text));
        if (indexes.size !== args.length || args.some((_, i) => !indexes.has(i))) {
          report(`Check placeholders in ${key.text}`);
        }
      }
    } else if (!file.startsWith("src/i18n/") &&
      (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) &&
      /\p{Script=Han}/u.test(node.text) && !(isTranslation(node.parent) && node.parent.arguments[0] === node) &&
      !protocol[file]?.includes(node.text)) {
      report(`Untranslated text: ${node.text.trim().slice(0, 50)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = dir + "/" + entry.name;
    if (entry.isDirectory()) scan(file);
    else if (/\.tsx?$/.test(file) && !file.includes(".test.")) visitFile(file);
  }
}

scan("src");
for (const list of Object.values(JSON.parse(read("src/i18n/native.json")))) {
  for (const key of list) messages.add(key);
}
for (const [key, fields] of Object.entries(JSON.parse(read("src/i18n/nativePatterns.json")))) {
  messages.add(key);
  const indexes = [...key.matchAll(/\{(\d+)\}/g)].map(m => Number(m[1]));
  if (!indexes.length || indexes.length !== fields.length || indexes.some((n, i) => n !== i) ||
      key.includes("}{") || !/\p{Script=Han}/u.test(key)) {
    problems.push(`Invalid native message pattern: ${key}`);
  }
}
const actions = read("src-tauri/src/management/catalog.rs");
for (const match of actions.matchAll(/^\s*"[^"]+",\s*"([^"]+)",\s*\w+,\s*(?:true|false),/gm)) {
  messages.add(match[1]);
}

const keys = [...messages].sort();
for (const locale of ["en", "ru", "ja"]) {
  const file = `src/i18n/${locale}.json`;
  const catalog = JSON.parse(read(file));
  const reordered = {};
  for (const key of keys) {
    const value = catalog[key];
    reordered[key] = value ?? "";
    if (typeof value !== "string" || !value.trim()) {
      problems.push(`${file} missing: ${key}`);
    } else if (locale !== "ja" && /\p{Script=Han}/u.test(value)) {
      problems.push(`${file} untranslated Chinese text: ${key}`);
    } else if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) {
      problems.push(file + " invalid control character: " + key);
    } else if (slots(key).join() !== slots(value).join()) {
      problems.push(`${file} placeholder mismatch: ${key}`);
    }
  }
  if (sync) {
    writeFileSync(file, JSON.stringify(reordered, null, 2) + "\n");
  } else {
    for (const key of Object.keys(catalog)) {
      if (!messages.has(key)) problems.push(`${file} unused: ${key}`);
    }
  }
}
if (problems.length) {
  console.error(problems.slice(0, 30).join("\n"));
  console.error(`${problems.length} i18n issues. Run npm run i18n:sync and fill in all missing translations.`);
  process.exitCode = 1;
} else {
  console.log(`i18n: ${keys.length} messages checked in en, ru, ja`);
}
