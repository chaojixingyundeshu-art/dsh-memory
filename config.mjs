/**
 * dsh-memory 配置。
 *
 * 一人一库：每个 AI 实例一份配置、一个 SQLite 文件，靠 agentId 隔离。
 * 换身份就换 agentId，库文件也会跟着换（除非你显式指定 dbPath）。
 *
 * 两种改法，都在模块加载时读一次，改完要重启引擎：
 *   1. 直接改下面的默认值。适合把整个文件夹拷进 profile 的装法。
 *   2. 不改本文件。把覆盖项写到 $HOME/memory/dsh-memory.config.json，
 *      或用环境变量 DSH_MEMORY_CONFIG 指向另一份 JSON。
 *      适合 `dsh plugin add` 装进 node_modules 的装法，更新插件时不会被盖掉。
 *
 * 优先级：环境变量 > JSON 文件 > 本文件默认值。
 * 环境变量：DSH_MEMORY_AGENT_ID、DSH_MEMORY_AGENT_NAME、DSH_MEMORY_DB_PATH、
 * DSH_MEMORY_SOURCE、DSH_MEMORY_AUTO_SURFACE（1/0、true/false、on/off）。
 * 没写 JSON、也没设这些变量时，导出的值和以前一样。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

/** ① 这个记忆库属于谁。所有读写都只认这个 id；库里的 identity 对不上就拒绝执行。 */
const AGENT_ID = "my-agent";

const defaults = {
  agentId: AGENT_ID,

  /** ② 显示名。只影响提示文字，比如「【XX的记忆 · 自动浮现】」。 */
  agentName: "我",

  /** ④ 写入 memories 时记的 source 字段，方便日后分辨哪条是工具写的、哪条是脚本灌的。 */
  source: AGENT_ID,

  /** ⑤ 每步之前自动召回并注入到对话里（关掉 = 退化成「只有主动调用才动」的死库）。 */
  autoSurface: true,

  /** 自动浮现注入几条 / 主动召回默认几条、上限几条。 */
  surfaceLimit: 3,
  recallLimitDefault: 5,
  recallLimitMax: 10,

  /** 排序参数：时间半衰期（天）与「被想起过多少次」的加成系数。 */
  halfLifeDays: 30,
  activityBoost: 0.15,

  /**
   * 单值槽位：这些 attribute 在一个身份下同时只能有一条有效值。
   * 再写一次不是覆盖，而是把旧值 invalidate（标记失效、保留在库里），符合「只失效、不删除」。
   */
  singleValueSlots: [
    "identity",
    "residence",
    "current_position",
    "status",
    "auto_saved",
    "memory",
  ],

  /** 写入原则：会被拼进 memory_store 的工具描述里，告诉模型该写什么、不该写什么。 */
  writePolicy: "只写属于我这个身份的经历与判断；不写别人的事，也不写猜测。",

  /** 追加停用词（2/3-gram 切分时，含这些字的词会被丢掉）。 */
  extraStopwords: [],

  /** ⑥ 偏好清单 PREFERENCES.md 的路径。空 = 与 dbPath 同目录。人写的便签，不是 memories 表。 */
  preferencesPath: "",

  /** ⑦ 从用户原话里保守识别偏好（喜欢…/以后别…/记住…）并写一条 preference。 */
  autoPreference: true,
};

function defaultDbPath(agentId) {
  return join(homedir(), "memory", `${agentId}.db`);
}

function userConfigPath() {
  const explicit = process.env.DSH_MEMORY_CONFIG;
  if (explicit) return explicit;
  const homeFile = join(homedir(), "memory", "dsh-memory.config.json");
  return existsSync(homeFile) ? homeFile : null;
}

function readUserFile() {
  const path = userConfigPath();
  if (!path) return {};
  if (!existsSync(path)) {
    throw new Error(`dsh-memory: 配置文件不存在: ${path}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`dsh-memory: 无法解析配置 ${path}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`dsh-memory: 配置 ${path} 必须是 JSON 对象`);
  }
  return parsed;
}

function requireString(key, value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`dsh-memory: 配置项 ${key} 必须是非空字符串`);
  }
  return value;
}

function requireBool(key, value) {
  if (typeof value !== "boolean") {
    throw new Error(`dsh-memory: 配置项 ${key} 必须是布尔值`);
  }
  return value;
}

function requireNumber(key, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`dsh-memory: 配置项 ${key} 必须是有限数字`);
  }
  return value;
}

function requireStringArray(key, value) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`dsh-memory: 配置项 ${key} 必须是字符串数组`);
  }
  return value;
}

/** 绝对路径原样保留；`~/`、`$HOME/` 和相对路径都落到用户主目录下。 */
function expandPath(p) {
  let rest = null;
  if (p === "~" || p === "$HOME") rest = "";
  else if (p.startsWith("~/")) rest = p.slice(2);
  else if (p.startsWith("$HOME/") || p.startsWith("$HOME\\")) rest = p.slice("$HOME/".length);
  if (rest !== null) return join(homedir(), rest);
  return isAbsolute(p) ? p : join(homedir(), p);
}

function envString(name) {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  return value;
}

function envBool(name) {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  if (["1", "true", "on", "yes"].includes(value)) return true;
  if (["0", "false", "off", "no"].includes(value)) return false;
  throw new Error(`dsh-memory: 环境变量 ${name} 只能是 1/0、true/false、on/off`);
}

function pick(file, key, coerce) {
  if (!Object.prototype.hasOwnProperty.call(file, key)) return defaults[key];
  const value = file[key];
  if (value === "" || value === null) return defaults[key];
  return coerce(key, value);
}

function buildConfig() {
  const file = readUserFile();
  const agentId = envString("DSH_MEMORY_AGENT_ID") ?? pick(file, "agentId", requireString);
  const agentName = envString("DSH_MEMORY_AGENT_NAME") ?? pick(file, "agentName", requireString);
  const dbFromEnv = envString("DSH_MEMORY_DB_PATH");
  const dbFromFile = Object.prototype.hasOwnProperty.call(file, "dbPath") && file.dbPath !== "" && file.dbPath !== null
    ? requireString("dbPath", file.dbPath)
    : undefined;
  const source = envString("DSH_MEMORY_SOURCE") ?? (
    Object.prototype.hasOwnProperty.call(file, "source") && file.source !== "" && file.source !== null
      ? requireString("source", file.source)
      : agentId
  );
  const autoFromEnv = envBool("DSH_MEMORY_AUTO_SURFACE");

  const dbPath = expandPath(dbFromEnv ?? dbFromFile ?? defaultDbPath(agentId));
  const prefFromFile = pick(file, "preferencesPath", requireString);

  return {
    /** ① 这个记忆库属于谁。所有读写都只认这个 id；库里的 identity 对不上就拒绝执行。 */
    agentId,
    /** ② 显示名。只影响提示文字，比如「【XX的记忆 · 自动浮现】」。 */
    agentName,
    /** ③ 库文件位置。默认 $HOME/memory/<agentId>.db */
    dbPath,
    /** ④ 写入 memories 时记的 source 字段。 */
    source,
    /** ⑤ 每步之前自动召回并注入到对话里。 */
    autoSurface: autoFromEnv ?? pick(file, "autoSurface", requireBool),
    surfaceLimit: pick(file, "surfaceLimit", requireNumber),
    recallLimitDefault: pick(file, "recallLimitDefault", requireNumber),
    recallLimitMax: pick(file, "recallLimitMax", requireNumber),
    halfLifeDays: pick(file, "halfLifeDays", requireNumber),
    activityBoost: pick(file, "activityBoost", requireNumber),
    singleValueSlots: pick(file, "singleValueSlots", requireStringArray),
    writePolicy: pick(file, "writePolicy", requireString),
    extraStopwords: pick(file, "extraStopwords", requireStringArray),
    preferencesPath: prefFromFile ? expandPath(prefFromFile) : join(dirname(dbPath), "PREFERENCES.md"),
    autoPreference: pick(file, "autoPreference", requireBool),
  };
}

export const config = buildConfig();
