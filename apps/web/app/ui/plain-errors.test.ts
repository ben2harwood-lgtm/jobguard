// CW-35: every error message the builder can see says what happened and what to do next, in plain words, with no codes.
// This walks every source file the designed builder screens import (the same reach as the screens themselves) and
// reads each piece of text with TypeScript's parser. It fails when:
//   - text shows a raw error code (CAPTURE_ID_REUSED) or puts a server code into the sentence (`refused (${code})`);
//   - text says something "could not" happen and nothing after it, in the same text or beside it (its buttons and links,
//     or the words in the same box), says what to do next ("Try again", "Reload the page", a "Retry" button).
// Text already like that when the check was added is listed in plain-errors-baseline.json, so the check stops new cases
// now. The list must only shrink: an entry that no longer matches fails too, so a fix also removes its line.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import baseline from "./plain-errors-baseline.json";

const root = path.resolve(__dirname, "../..");
const app = path.join(root, "app");

/** Words that tell the builder what to do next. */
export const NEXT_STEP = /\b(again|try|retry|give|paste|reload|refresh|tap|press|open|sign in|ask|go back|choose|pick|add|wait|type|enter|check|contact|come back|copy|edit|change|fix|use|remove|upload|call|close|leave|download|start)\b/iu;
const COULD_NOT = /\b(could ?n[o’']?t|couldn[’']t|could not)\b/iu;
const RAW_CODE = /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/u;
/** Elements that are only a line of text: look one level further out for the buttons beside them. */
const TEXT_ONLY = new Set(["p", "span", "strong", "em", "b", "small", "h1", "h2", "h3", "h4", "h5", "h6", "li", "label", "Note", "Tag"]);

export type Problem = { file: string; kind: "raw-code" | "code-in-text" | "no-next-step"; text: string };

export function sourceFiles(): string[] {
  const start: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/u.test(entry.name) && !/\.test\./u.test(entry.name)) start.push(full);
    }
  };
  walk(path.join(app, "(designed)"));
  const resolve = (from: string, spec: string) => {
    const base = spec.startsWith("@/") ? path.join(root, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
    if (!base) return null;
    for (const ext of ["", ".tsx", ".ts", "/index.tsx", "/index.ts"]) {
      const file = base + ext;
      if (existsSync(file) && statSync(file).isFile()) return file;
    }
    return null;
  };
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/gu)) {
      const next = resolve(file, match[1]!);
      if (next && next.startsWith(app) && !/\.test\./u.test(next) && !next.includes(`${path.sep}api${path.sep}`)) queue.push(next);
    }
  }
  return [...seen].sort();
}

const tagName = (node: ts.JsxElement | ts.JsxSelfClosingElement) =>
  (ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName).getText();

/** Every piece of text inside an element: its words, string literals and template text (button labels included). */
function elementText(node: ts.Node): string {
  const parts: string[] = [];
  const visit = (child: ts.Node) => {
    if (ts.isJsxText(child)) parts.push(child.text);
    else if (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) parts.push(child.text);
    else if (ts.isTemplateExpression(child)) parts.push(child.head.text, ...child.templateSpans.map(span => span.literal.text));
    ts.forEachChild(child, visit);
  };
  visit(node);
  return parts.join(" ").replace(/\s+/gu, " ");
}

/** Buttons and links beside a line of text: their labels can be the next step ("Try again"). */
const ACTIONS = new Set(["button", "a", "Link", "Action"]);

/**
 * What counts as "beside" a message: the rest of its own element, and in the element around a bare line of text, only
 * the words directly in it and its buttons and links. A whole card's text doesn't count (pre-review, 20 Dec): words like
 * open, add or check are in almost every card.
 */
function beside(node: ts.Node): string {
  let own: ts.JsxElement | ts.JsxSelfClosingElement | null = null;
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isJsxElement(at) || ts.isJsxSelfClosingElement(at)) { own = at; break; }
    if (ts.isFunctionLike(at)) return "";
  }
  if (!own) return "";
  const parts = [elementText(own)];
  if (!TEXT_ONLY.has(tagName(own))) return parts.join(" ");
  const parent = own.parent;
  if (!ts.isJsxElement(parent)) return parts.join(" ");
  for (const child of parent.children) {
    if (child === own) continue;
    if (ts.isJsxText(child)) parts.push(child.text);
    else if (ts.isJsxExpression(child) && child.expression && (ts.isStringLiteral(child.expression) || ts.isNoSubstitutionTemplateLiteral(child.expression))) parts.push(child.expression.text);
    else if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
      // A button or link beside it, also one wrapped in its own line (<p><Action>Try again</Action></p>).
      const actions = (at: ts.Node): void => {
        if ((ts.isJsxElement(at) || ts.isJsxSelfClosingElement(at)) && ACTIONS.has(tagName(at))) { parts.push(elementText(at)); return; }
        ts.forEachChild(at, actions);
      };
      actions(child);
    }
  }
  return parts.join(" ").replace(/\s+/gu, " ");
}

export function scan(file: string, source: string): Problem[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const problems: Problem[] = [];
  const visit = (node: ts.Node): void => {
    let text: string | null = null;
    let codeSpan = false;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent) || ts.isLiteralTypeNode(node.parent)) return;
      text = node.text;
    } else if (ts.isTemplateExpression(node)) {
      text = node.head.text + node.templateSpans.map(span => `{x}${span.literal.text}`).join("");
      codeSpan = node.templateSpans.some(span => /\.code\b|\bcode\b/u.test(span.expression.getText(sf)));
    } else if (ts.isJsxText(node)) {
      text = node.text.replace(/\s+/gu, " ").trim();
    }
    if (text === null || !/[a-z]{2,} [a-z]/iu.test(text)) { ts.forEachChild(node, visit); return; }
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (codeSpan && /\(\{x\}\)|: \{x\}|Error/u.test(text)) problems.push({ file: relative, kind: "code-in-text", text });
    if (RAW_CODE.test(text)) problems.push({ file: relative, kind: "raw-code", text });
    const said = text.match(COULD_NOT);
    if (said) {
      const after = text.slice(said.index! + said[0].length).replace(/^[^.!?]*[.!?]?/u, "");
      const near = beside(node).replace(text, " ");
      if (!NEXT_STEP.test(after) && !NEXT_STEP.test(near)) problems.push({ file: relative, kind: "no-next-step", text });
    }
  };
  visit(sf);
  return problems;
}

export const key = (problem: Problem) => `${problem.file} | ${problem.kind} | ${problem.text}`;

describe("CW-35 plain error messages", () => {
  it("finds a raw code, a code in the sentence, and a dead end, and accepts a next step beside the message", () => {
    const found = scan("x.tsx", [
      "const a = 'Refused (QUOTE_LOCKED). Reload the page.';",
      "const b = `Request refused (${result.code}).`;",
      "const c = 'The plan could not open.';",
      "const d = 'The plan could not open. Reload the page to try again.';",
      "const e = <div><p>The plan could not open.</p><button>Try again</button></div>;",
      "const f = <div><p>The plan could not open.</p><button>Close</button><p>Nothing was changed.</p></div>;",
      "const g = <Card><div><p>The plan could not open.</p></div><button>Open the plan</button></Card>;",
    ].join("\n")).map(problem => `${problem.kind}: ${problem.text}`);
    expect(found).toEqual([
      "raw-code: Refused (QUOTE_LOCKED). Reload the page.",
      "code-in-text: Request refused ({x}).",
      "no-next-step: The plan could not open.",
      "no-next-step: The plan could not open.",
    ]);
  });

  it("builder screens show no raw codes and no dead-end errors beyond the shrinking baseline", () => {
    const found = sourceFiles().flatMap(file => scan(file, readFileSync(file, "utf8"))).map(key);
    const allowed = new Set<string>(baseline.allowed);
    expect(found.filter(line => !allowed.has(line)), "new error text without a next step, or with a code: say what to do next").toEqual([]);
    const current = new Set(found);
    expect(baseline.allowed.filter(line => !current.has(line)), "fixed: remove these lines from plain-errors-baseline.json").toEqual([]);
  // It parses every screen's source: 5.2 s on a busy runner, past the default 5 s limit.
  }, 30_000);
});
