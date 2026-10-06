/**
 * 可选的初始化脚本：建库 + （可选）灌几条示例记忆。
 * 不跑它也能用 —— index.js 第一次加载时会自动建库建表、自动认领 identity。
 *
 *   node init.mjs          只建库 + 认领身份
 *   node init.mjs --demo   再灌 3 条合成的示例记忆（不是任何真人的数据）
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.mjs";

const DEMO = process.argv.includes("--demo");
mkdirSync(dirname(config.dbPath), { recursive: true });
const db = new DatabaseSync(config.dbPath);

db.exec(`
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
`);

// 旧库就地升级（跟 index.js 里的 migrate 保持一致）
{
  const cols = db.prepare("PRAGMA table_info(memories)").all().map((r) => r.name);
  if (!cols.includes("access_count")) db.exec("ALTER TABLE memories ADD COLUMN access_count INTEGER DEFAULT 0");
  if (!cols.includes("last_access")) db.exec("ALTER TABLE memories ADD COLUMN last_access REAL");
}

const now = Date.now() / 1000;
const A = config.agentId;

db.prepare("INSERT OR REPLACE INTO state(agent_id,key,value,reason,updated_at) VALUES(?,?,?,?,?)")
  .run(A, "identity", A, "初始化时认领", now);

// 第一条记忆由自己写下、声明边界 —— 这不是用户给的设定，是这个身份自己的第一条记录
db.prepare(
  `INSERT OR REPLACE INTO memories(id,agent_id,content,timestamp,source,attribute,is_audit,memory_type,valid_from,valid_until,invalidated_at,access_count)
   VALUES(?,?,?,?,?,?,0,?,?,?,NULL,0)`
).run(
  "mem-0001",
  A,
  `我是 ${A}。我的记忆只属于这个身份：我只写 agent_id=${A}，只读 agent_id=${A}。读取其它 agent 的记忆必须在用户明确要求下进行，并且必须标明来源——那些不是我的经历。`,
  now,
  "self",
  "identity",
  "permanent",
  now,
  null
);

if (DEMO) {
  const demo = [
    ["mem-demo-1", "example", "示例记忆：用户偏好把长内容写进文件而不是聊天窗口，因为聊天按 token 计费。", "preference", "fact"],
    ["mem-demo-2", "example", "示例记忆：本机是 Android，读屏取文字坐标，不能截图。", "fact", "fact"],
    ["mem-demo-3", "example", "示例记忆：某次长任务在最后一个环节因为路径写错而失败，之后先验证路径再执行。", "experience", "event"],
  ];
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO memories(id,agent_id,content,timestamp,source,attribute,is_audit,memory_type,valid_from,valid_until,invalidated_at,access_count)
     VALUES(?,?,?,?,?,?,0,?,?,NULL,NULL,0)`
  );
  demo.forEach(([id, , content, attribute, type], i) => stmt.run(id, A, content, now - i * 3600, "demo", attribute, type, now - i * 3600));
}

const n = db.prepare("SELECT COUNT(*) c FROM memories WHERE agent_id=?").get(A).c;
console.log("库已就绪: " + config.dbPath);
console.log(`agent_id = ${A}，记忆条数 = ${n}` + (DEMO ? "（含 3 条示例）" : ""));
console.log("state: " + JSON.stringify(db.prepare("SELECT key,value FROM state WHERE agent_id=?").all(A)));
writeFileSync(dirname(config.dbPath) + "/AGENT_ID", A + "\n");
db.close();
