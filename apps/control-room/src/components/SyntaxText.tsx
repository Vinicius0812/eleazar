import { useMemo, type ReactNode } from "react";

const extensions: Record<string, string> = { ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", json: "JSON", jsonc: "JSON", html: "HTML", htm: "HTML", xml: "HTML", svg: "HTML", css: "CSS", scss: "CSS", php: "PHP", py: "Python", sh: "Shell", bash: "Shell", ps1: "Shell", sql: "SQL", yml: "YAML", yaml: "YAML", toml: "YAML", md: "Markdown", c: "C/C++", h: "C/C++", cpp: "C/C++", java: "Java", go: "Go", rs: "Rust" };
const keywords = new Set("abstract and as async await bool boolean break case catch char class const continue def default delete do double echo elif else elseif enum except export extends false final finally float fn for foreach from func function if implements import in include instanceof int interface is lambda let match namespace new none not null or package pass private protected public raise readonly require return select static string struct super switch this throw trait true try type typeof undefined union use using var void while with yield".split(" "));
export function syntaxLanguage(path = ""): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return Object.hasOwn(extensions, ext) ? extensions[ext]! : "Texto simples";
}

/** A bounded lexical hint, rendered as React text; file contents are never interpreted as HTML. */
export function syntaxLines(text: string, path: string): ReactNode[][] {
  const plain = () => text.split(/\r?\n/).map((line) => [line]);
  const language = syntaxLanguage(path);
  if (language === "Texto simples" || text.length > 120_000) return plain();
  const comment = language === "HTML" ? "<!--[\\s\\S]*?(?:-->|$)" : language === "SQL" ? "--[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)" : ["Python", "Shell", "YAML", "Markdown"].includes(language) ? "#[^\\n]*" : language === "JSON" ? "(?!)" : "/\\*[\\s\\S]*?(?:\\*/|$)|//[^\\n]*" + (language === "PHP" ? "|#[^\\n]*" : "");
  const grammar = new RegExp(`(?<comment>${comment})|(?<string>"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\x60(?:\\\\.|[^\x60\\\\])*\x60)|(?<tag><\\/?[\\w:-]+)|(?<variable>\\$[A-Za-z_]\\w*)|(?<number>\\b\\d+(?:\\.\\d+)?\\b)|(?<word>\\b[A-Za-z_]\\w*\\b)`, "g");
  const lines: ReactNode[][] = [[]];
  let position = 0;
  let count = 0;
  function append(value: string, kind?: string) {
    value.split(/\r?\n/).forEach((part, index) => {
      if (index) lines.push([]);
      if (part) lines[lines.length - 1]!.push(kind ? <span key={count++} className={`syntax-${kind}`}>{part}</span> : part);
    });
  }
  for (const match of text.matchAll(grammar)) {
    if (count > 20_000) return plain();
    append(text.slice(position, match.index));
    const kind = Object.keys(match.groups ?? {}).find((key) => match.groups?.[key] !== undefined);
    append(match[0], kind === "word" ? keywords.has(match[0].toLowerCase()) ? "keyword" : undefined : kind);
    position = match.index! + match[0].length;
  }
  append(text.slice(position));
  return lines;
}

export function SyntaxText({ text, path = "" }: { text: string; path?: string | undefined }) {
  const lines = useMemo(() => syntaxLines(text, path), [text, path]);
  return <>{lines.map((line, index) => <span key={index}>{index ? "\n" : ""}{line}</span>)}</>;
}
