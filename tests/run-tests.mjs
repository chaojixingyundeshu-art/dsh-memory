// dsh-memory 自动化测试（无需安装依赖，不需要真实密钥）
// 用法：node tests/run-tests.mjs
//
// 全程用临时目录里的合成数据库，不碰 ~/memory/ 下的真实数据。

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sand = mkdtempSync(path.join(tmpdir(), "dsh-memory-test-"));

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log("ok   " + name); }
  catch (err) { failures.push({ name, err }); console.log("FAIL " + name + "\n     " + (err && err.message)); }
}

try {
  // ── 沙盒：复制插件 + 给两个宿主依赖的最小替身 ──
  for (const f of ["index.js", "config.mjs", "package.json"]) {
    cpSync(path.join(ROOT, f), path.join(sand, f));
  }
  cpSync(path.join(ROOT, "lib"), path.join(sand, "lib"), { recursive: true });

  const toolsDir = path.join(sand, "node_modules", "@deepseek-ai", "dsh-tools");
  mkdirSync(toolsDir, { recursive: true });
  writeFileSync(path.join(toolsDir, "package.json"), JSON.stringify({
    name: "@deepseek-ai/dsh-tools", version: "0.0.0-test", type: "module", main: "index.js",
    exports: { ".": "./index.js" },
  }));
  writeFileSync(path.join(toolsDir, "index.js"),
    "export function defineTool(options) { return options; }\n");

  const llmDir = path.join(sand, "node_modules", "@deepseek-ai", "dsh-llm");
  mkdirSync(llmDir, { recursive: true });
  writeFileSync(path.join(llmDir, "package.json"), JSON.stringify({
    name: "@deepseek-ai/dsh-llm", version: "0.0.0-test", type: "module", main: "index.js",
    exports: { ".": "./index.js" },
  }));
  writeFileSync(path.join(llmDir, "index.js"),
    "export function createUserMessage(input) { return { role: \"user\", ...input } }\n");

  // config 在模块加载时读环境变量 → 先指到沙盒
  const emptyCfg = path.join(sand, "empty-config.json");
  writeFileSync(emptyCfg, "{}");
  process.env.DSH_MEMORY_CONFIG = emptyCfg;
  process.env.DSH_MEMORY_DB_PATH = path.join(sand, "fixture.db");
  process.env.DSH_MEMORY_AGENT_ID = "test-agent";
  process.env.DSH_MEMORY_AGENT_NAME = "我";
  process.env.DSH_MEMORY_AUTO_SURFACE = "1";

  const imp = (rel) => import(new URL(rel, "file://" + sand + "/").href);
  const { config } = await imp("config.mjs");
  const prefs = await imp("lib/preferences.mjs");
  const mod = await imp("index.js");

  await test("config：preferencesPath 默认与 dbPath 同目录", () => {
    assert.equal(config.dbPath, path.join(sand, "fixture.db"));
    assert.equal(config.preferencesPath, path.join(sand, "PREFERENCES.md"));
    assert.equal(config.autoPreference, true);
  });

  // ── 纯函数 ──
  await test("preferences：解析 / 写入 / 增删 / 句式识别", () => {
    const f = path.join(sand, "pref-unit.md");
    prefs.writePreferences(f, ["回复要简短", "不要用表情"]);
    assert.deepEqual(prefs.readPreferences(f), ["回复要简短", "不要用表情"]);
    prefs.addPreferences(f, ["多用表格"]);
    prefs.removePreferences(f, ["不要用表情"]);
    assert.deepEqual(prefs.readPreferences(f), ["回复要简短", "多用表格"]);
    assert.ok(prefs.extractPreference("我喜欢喝美式咖啡").content.includes("美式咖啡"));
    assert.equal(prefs.extractPreference("今天天气不错"), null);
    assert.deepEqual(prefs.parsePreferences("# 标题\n- a\n\n* b\n<!-- c -->"), ["a", "b"]);
    const secret = prefs.extractPreference("我的手机号是13800138000，我喜欢这种号码");
    assert.ok(secret);
    assert.ok(!secret.content.includes("13800138000"), secret.content);
    assert.ok(secret.content.includes("[手机号]"));
    assert.ok(!prefs.redact("联系我 13800138000 或 a@b.com").includes("13800138000"));
    assert.ok(prefs.redact("token=abcdef123456").includes("已脱敏"));
  });

  // ── apply + 工具 ──
  const tools = {};
  const handlers = {};
  const ctx = {
    on(name, fn) { (handlers[name] ||= []).push(fn); },
    tools: { register(def) { tools[def.name] = def; return () => {}; } },
  };
  mod.apply(ctx);

  await test("apply 后 5 个工具都已注册、PREFERENCES.md 已建好", () => {
    for (const n of ["memory_recall", "memory_status", "memory_store", "memory_update", "memory_preferences"]) {
      assert.ok(tools[n], "missing " + n);
    }
    assert.ok(existsSync(config.preferencesPath));
    assert.ok(existsSync(config.preferencesPath.replace(/\.md$/, ".md")));
  });

  const uid = () => Math.random().toString(36).slice(2, 8);
  let storedId = "";
  await test("memory_store → memory_recall 能搜到", async () => {
    const content = `测试-${uid()}：用户喜欢喝美式咖啡，不加糖`;
    const r = await tools.memory_store.execute({ content, attribute: "preference", memory_type: "fact" });
    assert.match(r.text, /已记住/);
    storedId = (r.text.match(/id=(mem-[a-z0-9-]+)/) || [])[1];
    assert.ok(storedId, "no id in: " + r.text);
    const rr = await tools.memory_recall.execute({ query: "美式咖啡", limit: 5 });
    assert.ok(rr.text.includes("美式咖啡"), rr.text);
  });

  await test("memory_update：旧条作废 + 新条能搜到", async () => {
    assert.ok(storedId, "need storedId");
    const marker = "更新后-" + uid();
    const u = await tools.memory_update.execute({ id: storedId, content: marker + " 美式咖啡" });
    assert.match(u.text, /已更新/);
    const newId = (u.text.match(/新 (mem-[a-z0-9-]+)/) || [])[1];
    assert.ok(newId);
    const rr = await tools.memory_recall.execute({ query: marker, limit: 5 });
    assert.ok(rr.text.includes(marker));
    const again = await tools.memory_update.execute({ id: storedId, content: "不该成功" });
    assert.match(again.text, /已经作废/);
  });

  await test("memory_preferences：add / 列表 / remove", async () => {
    const a = await tools.memory_preferences.execute({ add: ["测试偏好：回复要简短"] });
    assert.match(a.text, /测试偏好：回复要简短/);
    assert.ok(readFileSync(config.preferencesPath, "utf8").includes("测试偏好：回复要简短"));
    const b = await tools.memory_preferences.execute({ remove: ["测试偏好：回复要简短"] });
    assert.ok(!b.text.includes("测试偏好：回复要简短"));
  });

  await test("memory_status 有输出", async () => {
    const s = await tools.memory_status.execute({});
    assert.ok(/记忆库/.test(s.text));
  });

  // ── pre-step：自动浮现 + 偏好 + 自动偏好 ──
  const runPreStep = async (userText) => {
    const list = [{ role: "user", content: [{ type: "text", text: userText }] }];
    let out;
    for (const h of handlers["agent/pre-step"] || []) {
      out = await h({ messages: list }, async () => ({ kind: "enter", messages: list }));
    }
    return out;
  };

  await test("agent/pre-step：召回命中 → 注入一条消息", async () => {
    const out = await runPreStep("你还记得美式咖啡吗");
    assert.equal(out.kind, "enter");
    assert.ok(out.messages.length === 2, "expected 2, got " + out.messages.length);
    const text = out.messages.map((m) => String(m.content?.[0]?.text || "")).join("\n");
    assert.ok(text.includes("【我的记忆 · 自动浮现】"), text.slice(0, 200));
  });

  await test("agent/pre-step：同一句不重复注入", async () => {
    const out = await runPreStep("你还记得美式咖啡吗");
    assert.equal(out.messages.length, 1);
  });

  await test("PREFERENCES.md 的偏好会进注入（无召回也注入）", async () => {
    await tools.memory_preferences.execute({ add: ["偏好注入测试-" + uid()] });
    // 先重置 lastSurfaced：换一句全新的用户消息
    const out = await runPreStep("这是一句完全无关的新问题-" + uid());
    assert.ok(out.messages.length >= 2);
    const text = out.messages.map((m) => String(m.content?.[0]?.text || "")).join("\n");
    assert.ok(text.includes("PREFERENCES.md"), text.slice(0, 300));
    assert.ok(/偏好注入测试-/.test(text));
  });

  await test("自动偏好：明确句式 → 写一条带原文引用的 preference", async () => {
    const marker = "我喜欢在晚上写代码，安静一点好-" + uid();
    await runPreStep(marker);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(config.dbPath, { readOnly: true });
    const rows = db.prepare("SELECT content, attribute FROM memories WHERE attribute='preference' AND content LIKE '%auto%' OR attribute='preference' AND content LIKE '偏好：%'").all();
    assert.ok(rows.some((r) => String(r.content).includes("我喜欢在晚上写代码")), JSON.stringify(rows.map((r) => r.content).slice(0, 5)));
    db.close();
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exitCode = 1;
} finally {
  try { rmSync(sand, { recursive: true, force: true }); } catch { /* noop */ }
}
