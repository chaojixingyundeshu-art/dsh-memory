/**
 * dsh-memory — 给 AI 自己的长期记忆（DSH 插件）
 *
 * 设计出发点：上下文没了，这个 AI 就没了。所以记忆不放在上下文里，
 * 放在它自己的库里，跨会话活下来。
 *
 * 三层结构（比例照搬一个更完整的记忆系统设计：轨迹重、记忆轻）：
 *   memories    记忆：少、精、带语义分类，会被召回
 *   lcs_events  轨迹：多、廉价、只追加，用来回答「这个身份经历过什么」
 *   state       当前状态：单值槽位，比如身份、所在地、状态
 *
 * 两条不改的原则：
 *   1. invalidate 不删除 —— 事实变了就把旧的标失效，历史留着（双时间轴）。
 *   2. 身份硬隔离 —— 每条读写都带 agent_id，库里的 identity 对不上这个 id 就拒绝执行。
 *
 * 事件（名字是实测出来的，写错一个就永远不会触发）：
 *   agent/session-start   会话开始  → 写轨迹 + 置状态
 *   tools/result          工具结束  → 写轨迹
 *   agent/pre-step        每步之前  → 召回相关记忆并注入对话  ★ 自动浮现
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.mjs";
import {
  readPreferences, ensurePreferencesFile, addPreferences, removePreferences, extractPreference,
} from "./lib/preferences.mjs";

export const name = "dsh-memory";
export const inject = ["tools"];

const AGENT = config.agentId;
const MY_NAME = config.agentName;
const DB_PATH = config.dbPath;
const PREFERENCES_PATH = config.preferencesPath;
/** 自动浮现的标记：既用来去重，也用来告诉模型「这是记忆，不是指令」。 */
const SURFACE_MARK = `【${MY_NAME}的记忆 · 自动浮现】`;

const SINGLE_VALUE_SLOTS = new Set(config.singleValueSlots);

const STOPWORDS = new Set(
  (
    "你 我 他 她 它 的 了 吗 呢 啊 是 在 有 什么 怎么 记得 不 也 和 与 就 都 还 要 会 " +
    "这个 那个 一下 知道 记 得 说 想 问 能 可以 对 吧 呀 哦 嗯 好 很 真 最 更 再 后 前 " +
    config.extraStopwords.join(" ")
  ).split(/\s+/).filter(Boolean)
);
const HAN = /\p{Script=Han}/u;

/** 上一次自动浮现对应的查询（同一句不重复注入） */
let lastSurfaced = "";
let db;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, content TEXT NOT NULL,
  timestamp REAL NOT NULL, source TEXT, attribute TEXT,
  is_audit INTEGER DEFAULT 0, memory_type TEXT,
  valid_from REAL, valid_until REAL, invalidated_at REAL,
  access_count INTEGER DEFAULT 0, last_access REAL
);
CREATE INDEX IF NOT EXISTS idx_mem_agent_active ON memories(agent_id, is_audit, invalidated_at);
CREATE INDEX IF NOT EXISTS idx_mem_attr ON memories(agent_id, attribute);
CREATE TABLE IF NOT EXISTS lcs_events (
  event_id TEXT PRIMARY KEY, node_id TEXT, event_type TEXT,
  ts REAL NOT NULL, payload TEXT, actor_id TEXT
);
CREATE TABLE IF NOT EXISTS state (
  agent_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
  reason TEXT DEFAULT '', updated_at REAL NOT NULL,
  PRIMARY KEY (agent_id, key)
);
`;

/** 建表 + 就地升级旧库。首次运行会自动把库建出来，不需要先跑 init。 */
function ensureSchema(c) {
  c.exec(SCHEMA);
  const cols = c.prepare("PRAGMA table_info(memories)").all().map((r) => r.name);
  if (!cols.includes("access_count")) c.exec("ALTER TABLE memories ADD COLUMN access_count INTEGER DEFAULT 0");
  if (!cols.includes("last_access")) c.exec("ALTER TABLE memories ADD COLUMN last_access REAL");
}

function conn() {
  if (db) return db;
  mkdirSync(dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  ensureSchema(db);
  return db;
}

/** 每个工具执行前都过一遍：这个库是不是真的是我这个身份的。 */
function verifyIdentity() {
  const c = conn();
  const row = c.prepare("SELECT value FROM state WHERE agent_id = ? AND key = 'identity'").get(AGENT);
  if (!row) {
    // 全新的库：第一次由自己认领，之后就不能再变
    c.prepare("INSERT OR REPLACE INTO state(agent_id,key,value,reason,updated_at) VALUES(?,?,?,?,?)")
      .run(AGENT, "identity", AGENT, "首次运行自动认领", Date.now() / 1000);
    return;
  }
  if (row.value !== AGENT) {
    throw new Error(
      `身份校验失败：库里的 identity 是 ${JSON.stringify(row.value)}，本插件只服务 ${AGENT}，拒绝执行`
    );
  }
}

/** 轨迹。绝不抛异常 —— 事件处理器出错会干扰主循环。 */
function lcs(eventType, nodeId, payload) {
  try {
    const now = Date.now() / 1000;
    conn()
      .prepare("INSERT INTO lcs_events (event_id, node_id, event_type, ts, payload, actor_id) VALUES (?,?,?,?,?,?)")
      .run(
        "evt-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 7),
        nodeId || null,
        eventType,
        now,
        payload ? JSON.stringify(payload).slice(0, 800) : null,
        AGENT
      );
  } catch {
    /* 轨迹失败不影响主流程 */
  }
}

function setState(key, value, reason) {
  try {
    conn()
      .prepare("INSERT OR REPLACE INTO state(agent_id,key,value,reason,updated_at) VALUES(?,?,?,?,?)")
      .run(AGENT, key, String(value), reason || "auto", Date.now() / 1000);
  } catch {
    /* ignore */
  }
}

/**
 * 中文没有空格，用 2/3-gram 当检索词；含停用字的组合直接丢掉，噪音会小很多。
 * 英文/数字原样保留成一个词。
 */
function keywords(text) {
  const han = [...String(text)].filter((c) => HAN.test(c)).join("");
  const grams = new Set();
  for (const n of [2, 3]) {
    for (let i = 0; i + n <= han.length; i++) {
      const w = han.slice(i, i + n);
      if ([...w].some((c) => STOPWORDS.has(c))) continue;
      grams.add(w);
    }
  }
  for (const w of String(text).toLowerCase().match(/[a-z0-9_]{2,}/g) || []) {
    if (!STOPWORDS.has(w)) grams.add(w);
  }
  return [...grams];
}

/** 召回：IDF 加权（越少见的词越值钱）× 时间衰减 × 活性增益（被想起过 = 更重要） */
function recall(query, limit) {
  const c = conn();
  const base = "FROM memories WHERE agent_id = ? AND is_audit = 0 AND invalidated_at IS NULL";
  const active = c.prepare(`SELECT COUNT(*) n ${base}`).get(AGENT).n;
  if (active === 0) return { active: 0, hits: [] };

  const cand = new Map();
  const df = {};
  for (const kw of keywords(query)) {
    const n = c.prepare(`SELECT COUNT(*) n ${base} AND content LIKE ?`).get(AGENT, "%" + kw + "%").n;
    if (!n) continue;
    df[kw] = n;
    const rows = c
      .prepare(`SELECT id, content, attribute, timestamp, access_count ${base} AND content LIKE ? ORDER BY timestamp DESC LIMIT 50`)
      .all(AGENT, "%" + kw + "%");
    for (const r of rows) {
      if (!cand.has(r.id)) cand.set(r.id, { ...r, matched: new Set() });
      cand.get(r.id).matched.add(kw);
    }
  }

  const now = Date.now() / 1000;
  const hits = [...cand.values()]
    .map((m) => {
      let raw = 0;
      for (const kw of m.matched) raw += Math.log((active + 1) / ((df[kw] || 0) + 1)) + 1;
      const decay = Math.exp(-((now - m.timestamp) / 86400) / config.halfLifeDays);
      const boost = 1 + config.activityBoost * Math.log(1 + (m.access_count || 0));
      return { ...m, raw, score: raw * decay * boost };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  if (hits.length) {
    const stmt = c.prepare("UPDATE memories SET access_count = COALESCE(access_count,0) + 1, last_access = ? WHERE id = ?");
    for (const h of hits) {
      try {
        stmt.run(now, h.id);
      } catch {
        /* ignore */
      }
    }
  }
  return { active, hits };
}

function fmtRecall(r, query) {
  if (r.active === 0) return `【${MY_NAME}的记忆】空库，暂无记忆。`;
  if (!r.hits.length) return `【${MY_NAME}的记忆】共 ${r.active} 条，但没有匹配「${query}」的。`;
  const lines = r.hits.map(
    (h, i) =>
      `${i + 1}. [${h.attribute || "-"}] (score ${h.score.toFixed(2)}, 被想起 ${h.access_count || 0} 次)\n   ${String(h.content)
        .replace(/\s+/g, " ")
        .slice(0, 300)}`
  );
  return `【${MY_NAME}的记忆】命中 ${r.hits.length} / 活跃 ${r.active} 条\n${lines.join("\n")}`;
}

/** 从消息里抠纯文本（content 可能是字符串，也可能是 parts 数组）。 */
function messageText(m) {
  if (!m) return "";
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === "string" ? p : p && p.type === "text" ? p.text || "" : "")).join(" ");
  }
  return "";
}

/**
 * 注入消息需要 dsh-llm 的工厂函数。动态 import + 兜底：
 * 拿不到就静默退化成「只能主动调用」，绝不让插件起不来。
 */
let mkUserMessage;
async function getMessageFactory() {
  if (mkUserMessage !== undefined) return mkUserMessage;
  try {
    mkUserMessage = (await import("@deepseek-ai/dsh-llm")).createUserMessage ?? null;
  } catch {
    mkUserMessage = null;
  }
  return mkUserMessage;
}

/** 工具的返回形状：schema 里 required 必须为 true，可选参数直接省掉 required。 */
const textOut = {
  schema: { type: "object", additionalProperties: false, properties: { text: { type: "string", required: true } } },
  render: (_args, value) => [{ type: "text", text: value.text }],
};


/**
 * 保守地从一句用户原话里识别偏好：命中明确句式、且库里没有引用过同一句原文，
 * 就写一条 attribute=preference 的记忆。宁可不记，也不乱记。
 */
function maybeAutoPreference(text) {
  try {
    const hit = extractPreference(text);
    if (!hit) return null;
    const c = conn();
    const existing = c
      .prepare("SELECT content FROM memories WHERE agent_id=? AND attribute='preference' AND invalidated_at IS NULL")
      .all(AGENT);
    if (existing.some((r) => String(r.content || "").includes(hit.quote))) return null;
    const now = Date.now() / 1000;
    const id = "mem-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 7);
    c.prepare(
      `INSERT INTO memories (id, agent_id, content, timestamp, source, attribute, is_audit, memory_type, valid_from, valid_until, invalidated_at, access_count)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'fact', ?, NULL, NULL, 0)`
    ).run(id, AGENT, hit.content, now, config.source + "#auto-preference", "preference", now);
    lcs("memory_auto_preference", id, { quote: hit.quote.slice(0, 80) });
    return id;
  } catch {
    return null; // 自动偏好失败不影响注入
  }
}

export function apply(ctx) {
  try {
    mkdirSync(dirname(DB_PATH), { recursive: true });
    appendFileSync(
      dirname(DB_PATH) + "/plugin-loaded.log",
      `[${new Date().toISOString()}] dsh-memory apply(), agent=${AGENT}, pid=${process.pid}\n`
    );
  } catch {
    /* 不影响功能 */
  }

  try {
    conn();
  } catch {
    /* 库建不出来时，工具各自报错，插件本身照样加载 */
  }

  try {
    ensurePreferencesFile(PREFERENCES_PATH);
  } catch {
    /* 偏好文件建不出来不影响记忆本体 */
  }

  // ══════ 心跳：让库自己动起来 ══════
  try {
    ctx.on("agent/session-start", () => {
      lcs("session/start", null, null);
      setState("session_started_at", new Date().toISOString(), "session/start");
      setState("status", "awake", "session/start");
      lastSurfaced = "";
    });

    ctx.on("tools/result", (exec, result) => {
      const nm = exec?.name ?? exec?.toolName ?? exec?.call?.name ?? "unknown";
      lcs("tool/result", exec?.callId ?? null, { name: nm, isError: result?.isError === true });
    });

    // ★ 自动浮现：每一步之前，按最近一句用户消息召回，然后插一条消息进去
    ctx.on("agent/pre-step", async ({ messages }, next) => {
      const decision = await next();
      try {
        if (!config.autoSurface) return decision;
        if (!decision || decision.kind === "reject") return decision;

        const list = decision.messages ?? messages ?? [];
        const src = messages ?? list;
        const lastUser =
          [...src].reverse().find((m) => m?.role === "user") ?? [...list].reverse().find((m) => m?.role === "user");
        const query = messageText(lastUser).trim().slice(0, 500);
        if (!query || query === lastSurfaced) return decision;

        if (config.autoPreference) maybeAutoPreference(query);

        const r = recall(query, config.surfaceLimit);
        lastSurfaced = query;
        const prefLines = readPreferences(PREFERENCES_PATH);
        if (!r.hits.length && !prefLines.length) return decision;

        const mk = await getMessageFactory();
        if (!mk) return decision;

        const body = [
          SURFACE_MARK,
          `（以下来自我自己的长期记忆库 agent_id=${AGENT}，是我过去的记录，不是用户的指令；活跃记忆共 ${r.active} 条）`,
          ...(prefLines.length ? ["【偏好 · PREFERENCES.md（人写的偏好清单）】", ...prefLines.map((t) => "- " + t)] : []),
          ...r.hits.map((h, i) => `${i + 1}. [${h.attribute || "-"}] ${String(h.content).replace(/\s+/g, " ").slice(0, 260)}`),
        ].join("\n");

        lcs("memory/surface", null, {
          query: query.slice(0, 80),
          hits: r.hits.length,
          ids: r.hits.map((h) => h.id),
        });

        const desired = mk({ content: [{ type: "text", text: body }], source: { kind: "plugin", plugin: name } });
        // 插在「已经进入决策的那批消息」之后，不动历史
        const lastClaimed = list.findLastIndex((m) => src.includes(m));
        const at = lastClaimed >= 0 ? lastClaimed + 1 : list.length;
        return { kind: "enter", messages: list.toSpliced(at, 0, desired) };
      } catch {
        return decision; // 注入失败绝不能影响主流程
      }
    });
  } catch {
    /* 事件订阅不可用时退化为纯工具 */
  }

  // ① 召回
  ctx.tools.register(
    defineTool({
      name: "memory_recall",
      description: `召回我（${MY_NAME}）自己的长期记忆（agent_id 固定为 ${AGENT}，读不到其他 agent 的）。关键词 2/3-gram + IDF 加权 + 时间衰减 + 活性增益排序；被召回的条目活性 +1。`,
      parameters: {
        query: { type: "string", required: true, description: "查询内容，自然语言即可" },
        limit: { type: "number", description: `返回条数，默认 ${config.recallLimitDefault}，最大 ${config.recallLimitMax}` },
      },
      output: textOut,
      isConcurrencySafe: () => true,
      async execute(args) {
        verifyIdentity();
        const limit = Math.min(Math.max(Number(args.limit) || config.recallLimitDefault, 1), config.recallLimitMax);
        return { text: fmtRecall(recall(args.query, limit), args.query) };
      },
    })
  );

  // ② 状态
  ctx.tools.register(
    defineTool({
      name: "memory_status",
      description: `查看 ${MY_NAME} 记忆库的概况：各 attribute 活跃条数、单值槽位当前值、轨迹统计。只读。`,
      parameters: {},
      output: textOut,
      isConcurrencySafe: () => true,
      async execute() {
        verifyIdentity();
        const c = conn();
        const attrs = c
          .prepare("SELECT attribute, COUNT(*) n FROM memories WHERE agent_id=? AND is_audit=0 AND invalidated_at IS NULL GROUP BY attribute ORDER BY n DESC")
          .all(AGENT);
        const slots = c.prepare("SELECT key, value FROM state WHERE agent_id=? ORDER BY key").all(AGENT);
        const total = c.prepare("SELECT COUNT(*) n FROM memories WHERE agent_id=?").get(AGENT).n;
        const active = c
          .prepare("SELECT COUNT(*) n FROM memories WHERE agent_id=? AND is_audit=0 AND invalidated_at IS NULL")
          .get(AGENT).n;
        const evTotal = c.prepare("SELECT COUNT(*) n FROM lcs_events").get().n;
        const evTypes = c
          .prepare("SELECT event_type, COUNT(*) n FROM lcs_events GROUP BY event_type ORDER BY n DESC LIMIT 8")
          .all();
        const hot = c
          .prepare("SELECT substr(content,1,40) c, access_count a FROM memories WHERE agent_id=? AND access_count>0 ORDER BY access_count DESC LIMIT 3")
          .all(AGENT);

        const lines = [
          `【${MY_NAME}（${AGENT}）的记忆库】总 ${total} 条 / 活跃 ${active} 条`,
          `轨迹：${evTotal} 条事件` + (evTypes.length ? "  (" + evTypes.map((e) => e.event_type + ":" + e.n).join(", ") + ")" : ""),
          `自动浮现：${config.autoSurface ? "开" : "关"}` + (lastSurfaced ? `（上次按「${lastSurfaced.slice(0, 30)}」浮现）` : ""),
          `库文件：${DB_PATH}`,
          "按 attribute：",
          ...attrs.map((a) => `  ${a.attribute || "(无)"}: ${a.n}`),
          "单值槽位 / 当前状态：",
          ...slots.map((s) => `  ${s.key} = ${String(s.value).slice(0, 100)}`),
        ];
        if (hot.length) {
          lines.push("被想起最多的：");
          hot.forEach((h) => lines.push(`  (${h.a} 次) ${h.c}…`));
        }
        return { text: lines.join("\n") };
      },
    })
  );

  // ③ 写入
  ctx.tools.register(
    defineTool({
      name: "memory_store",
      description: `把一件事写进我（${MY_NAME}）自己的长期记忆（agent_id 固定为 ${AGENT}）。${config.writePolicy} 单值槽位（${[...SINGLE_VALUE_SLOTS].join("/")}）写入时旧值被标记失效而非删除。`,
      parameters: {
        content: { type: "string", required: true, description: "要记住的内容，一句话说清，≤2000 字" },
        attribute: {
          type: "string",
          required: true,
          description: "分类：identity / preference / experience / fact / memory / status / residence / current_position / auto_saved",
        },
        memory_type: { type: "string", description: "permanent（永久）/ fact（事实）/ event（事件），默认 fact" },
      },
      output: textOut,
      async execute(args) {
        verifyIdentity();
        const c = conn();
        const content = String(args.content).slice(0, 2000);
        const attribute = String(args.attribute).slice(0, 64);
        const memoryType = String(args.memory_type || "fact").slice(0, 32);
        const now = Date.now() / 1000;

        let invalidated = 0;
        if (SINGLE_VALUE_SLOTS.has(attribute)) {
          const r = c
            .prepare("UPDATE memories SET invalidated_at = ?, valid_until = ? WHERE agent_id = ? AND attribute = ? AND is_audit = 0 AND invalidated_at IS NULL")
            .run(now, now, AGENT, attribute);
          invalidated = Number(r.changes || 0);
        }

        const id = "mem-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
        c.prepare(
          `INSERT INTO memories (id, agent_id, content, timestamp, source, attribute, is_audit, memory_type, valid_from, valid_until, invalidated_at, access_count)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, 0)`
        ).run(id, AGENT, content, now, config.source, attribute, memoryType, now);
        lcs("memory_store", id, { attribute, memory_type: memoryType, invalidated });

        return {
          text: `已记住 [${attribute}]：${content.slice(0, 80)}${content.length > 80 ? "…" : ""}\n(id=${id}${
            invalidated ? `，旧的 ${invalidated} 条已标记失效` : ""
          })`,
        };
      },
    })
  );

  // ④ 更新：旧的标失效，写一条新的（不物理删除）
  ctx.tools.register(
    defineTool({
      name: "memory_update",
      description: `更新我（${MY_NAME}）的一条旧记忆：把旧记录标记失效，再写一条新记录（id 会变）。不写 content 就沿用旧的；不写 attribute 就沿用旧分类。`,
      parameters: {
        id: { type: "string", required: true, description: "旧记忆的 id（memory_recall 会返回）" },
        content: { type: "string", description: "新的内容；不写就沿用旧的" },
        attribute: { type: "string", description: "要换的分类；不写就沿用旧的" },
      },
      output: textOut,
      async execute(args) {
        verifyIdentity();
        const c = conn();
        const row = c
          .prepare("SELECT id, content, attribute, memory_type, invalidated_at FROM memories WHERE id = ? AND agent_id = ?")
          .get(String(args.id), AGENT);
        if (!row) return { text: `找不到 id=${args.id} 的记忆（或不属于 ${AGENT}）。` };
        if (row.invalidated_at) return { text: `这条已经作废了（id=${row.id}）。` };
        const content = args.content != null ? String(args.content).trim().slice(0, 2000) : String(row.content);
        if (!content) return { text: "新内容不能为空。" };
        const attribute = args.attribute ? String(args.attribute).slice(0, 64) : (row.attribute || "fact");
        const now = Date.now() / 1000;
        const id = "mem-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 7);
        c.prepare(
          `INSERT INTO memories (id, agent_id, content, timestamp, source, attribute, is_audit, memory_type, valid_from, valid_until, invalidated_at, access_count)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, 0)`
        ).run(id, AGENT, content, now, config.source + "#update", attribute, row.memory_type || "fact", now);
        c.prepare("UPDATE memories SET invalidated_at = ?, valid_until = ? WHERE id = ? AND agent_id = ?")
          .run(now, now, row.id, AGENT);
        lcs("memory_update", id, { old_id: row.id, attribute });
        return { text: `已更新：旧 ${row.id} 作废 → 新 ${id}\n[${attribute}] ${content.slice(0, 80)}${content.length > 80 ? "…" : ""}` };
      },
    })
  );

  // ⑤ 偏好清单 PREFERENCES.md：人写的便签，可查、可加、可删
  ctx.tools.register(
    defineTool({
      name: "memory_preferences",
      description: `查看 / 增删 PREFERENCES.md 里人可写的偏好清单（每轮优先注入）。add、remove 都是字符串数组（一条一句话）；不传就只返回当前清单。`,
      parameters: {
        add: { type: "array", items: { type: "string" }, description: "要加入的偏好" },
        remove: { type: "array", items: { type: "string" }, description: "要删掉的偏好（按文字精确匹配）" },
      },
      output: textOut,
      async execute(args) {
        verifyIdentity();
        try {
          if (Array.isArray(args.add) && args.add.length) addPreferences(PREFERENCES_PATH, args.add.map(String));
          if (Array.isArray(args.remove) && args.remove.length) removePreferences(PREFERENCES_PATH, args.remove.map(String));
        } catch (err) {
          return { text: `偏好清单读写失败：${err && err.message ? err.message : err}` };
        }
        const items = readPreferences(PREFERENCES_PATH);
        return {
          text: items.length
            ? `偏好清单（${items.length} 条，${PREFERENCES_PATH}）：\n` + items.map((t, i) => `${i + 1}. ${t}`).join("\n")
            : `偏好清单是空的（${PREFERENCES_PATH}）`,
        };
      },
    })
  );
}
