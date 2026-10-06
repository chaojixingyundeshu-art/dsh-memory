/**
 * dsh-memory 配置 —— 开源版里唯一需要你改的文件。
 *
 * 一人一库：每个 AI 实例一份 config、一个 SQLite 文件，靠 agentId 隔离。
 * 换身份就换 agentId，库文件也会跟着换（除非你显式指定 dbPath）。
 */
import { homedir } from "node:os";
import { join } from "node:path";

const AGENT_ID = "my-agent";

export const config = {
  /** ① 这个记忆库属于谁。所有读写都只认这个 id；库里的 identity 对不上就拒绝执行。 */
  agentId: AGENT_ID,

  /** ② 显示名。只影响提示文字，比如「【XX的记忆 · 自动浮现】」。 */
  agentName: "我",

  /** ③ 库文件位置。默认 $HOME/memory/<agentId>.db */
  dbPath: join(homedir(), "memory", `${AGENT_ID}.db`),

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
  writePolicy:
    "只写属于我这个身份的经历与判断；不写别人的事，也不写猜测。",

  /** 追加停用词（2/3-gram 切分时，含这些字的词会被丢掉）。 */
  extraStopwords: [],
};
