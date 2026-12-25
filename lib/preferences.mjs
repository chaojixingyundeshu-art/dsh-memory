// PREFERENCES.md：人可读、可手改的偏好清单。
// 每行以「- 」开头的一条偏好会被优先注入；空行、# 开头的行忽略。
// 改完保存，下一轮生效，不用重启。
//
// 这一层和 memories 表是两回事：memories 是 AI 自己记的，
// PREFERENCES.md 是「人写给 AI 的偏好便签」。

import { readFileSync, writeFileSync } from "node:fs";

export const PREFERENCES_HEADER = [
  "# 偏好",
  "",
  "> 人可以直接改这份清单：每行以「- 」开头的是一条偏好，会优先注入到 AI 的上下文。",
  "> 空行和 # 开头的行会被忽略。保存后下一轮生效，不用重启。",
  "",
].join("\n");

export function parsePreferences(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]\s+(.+?)\s*$/);
    if (m && m[1] && !m[1].startsWith("<!--")) out.push(m[1]);
  }
  return [...new Set(out)];
}

export function readPreferences(file) {
  try { return parsePreferences(readFileSync(file, "utf8")); } catch { return []; }
}

export function writePreferences(file, items) {
  const list = [...new Set((items || []).map((s) => String(s).trim()).filter(Boolean))];
  const body = list.length ? list.map((t) => "- " + t).join("\n") + "\n" : "";
  writeFileSync(file, PREFERENCES_HEADER + body, "utf8");
  return list;
}

export function ensurePreferencesFile(file) {
  try { readFileSync(file); return false; } catch { writePreferences(file, []); return true; }
}

export function addPreferences(file, items) {
  const cur = readPreferences(file);
  return writePreferences(file, [...cur, ...(items || [])]);
}

export function removePreferences(file, items) {
  const drop = new Set((items || []).map((s) => String(s).trim()).filter(Boolean));
  return writePreferences(file, readPreferences(file).filter((t) => !drop.has(t)));
}

// ── 从用户原话里保守地识别「偏好」───────────────
// 只认几种明确句式，宁可漏，不乱记。
const PREF_PATTERNS = [
  /我(?:很|最|比较|特别|平时|一般|一直)?(?:喜欢|偏好|偏爱|讨厌|不喜欢|受不了|习惯用|习惯)([^。！？\n]{2,40})/,
  /(?:以后|之后|今后|下次)(?:请|要|别|不要|不用|别再)([^。！？\n]{2,40})/,
  /(?:你)?(?:以后)?(?:别再|不要再用|不要再|别用|别再用)([^。！？\n]{2,40})/,
  /记住(?:我|：|:)?\s*([^。！？\n]{2,40})/,
];


/** 脱敏：邮件、手机号、证件号、密钥/token、链接、长串、长数字。原文引用前先过这里。 */
export function redact(text) {
  let t = String(text || "");
  t = t.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[邮箱]");
  t = t.replace(/\b1[3-9]\d{9}\b/g, "[手机号]");
  t = t.replace(/\b\d{17}[\dXx]\b/g, "[证件号]");
  t = t.replace(/\b(?:sk|pk|ghp|gho|ghs|ghu|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, "[密钥]");
  t = t.replace(/(密码|password|passwd|pwd|secret|token|api[_-]?key)\s*[:=：]?\s*[^\s，。；;]{3,}/gi, "$1=[已脱敏]");
  t = t.replace(/https?:\/\/[^\s]+/g, "[链接]");
  t = t.replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[长串]");
  t = t.replace(/\b\d{6,}\b/g, "[数字]");
  return t;
}

/** 命中返回 {content, quote}，content 里带上原文引用；没命中返回 null。 */
export function extractPreference(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length < 6) return null;
  for (const re of PREF_PATTERNS) {
    const m = t.match(re);
    if (!m || !m[0]) continue;
    const redacted = redact(t);
    const quote = redacted.length > 80 ? redacted.slice(0, 80) + "…" : redacted;
    return { content: "偏好：" + redact(m[0].trim()) + "（原文：「" + quote + "」）", quote };
  }
  return null;
}
