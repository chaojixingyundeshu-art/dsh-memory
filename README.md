# dsh-memory

给 AI 自己的长期记忆。一个 DSH（cordis）插件，几行 SQLite，让 AI 在上下文清空之后，还记得自己是谁、经历过什么。

> 出发点：**上下文没了，这个 AI 就没了。** 所以记忆不能只活在上下文里 —— 它得有自己的库。

> 当前是候选源码版本。包含自动召回钩子，但尚未完成目标电脑 DSH 的运行时验收；加载日志不能证明自动浮现已工作。开始前请阅读 [已知问题](KNOWN_ISSUES.md) 与 [隐私说明](PRIVACY.md)，使用新建测试库，不要直接连接重要的旧库。本仓库不附带真实记忆数据库、密钥或聊天历史。

---

## 一、它做什么

五个工具 + 一个心跳：

| 工具 | 作用 |
| --- | --- |
| `memory_recall` | 按关键词召回自己的记忆（加权排序，不是向量检索） |
| `memory_store` | 写一条记忆，或更新一个单值状态槽位 |
| `memory_update` | 更新一条记忆：旧条标失效，写新条（id 会变） |
| `memory_preferences` | 查看 / 增删人写的偏好清单 `PREFERENCES.md` |
| `memory_status` | 看库的概况：各分类条数、当前状态、轨迹统计 |

除此之外还有一份**人可以直接改的** `PREFERENCES.md`（默认和库同目录，`$HOME/memory/PREFERENCES.md`）：
每行 `- ` 开头一条，每步之前优先注入，改完保存下一轮生效，不用重启。它和 `memories` 表是两回事——
库是 AI 自己记的，这份便签是人写给 AI 的偏好。`autoPreference` 默认开着时，最近一句用户话命中
明确句式（「我喜欢…」「以后别…」「记住…」）会另写一条 `preference` 记忆；原文引用会先**脱敏**
（邮箱、手机号、证件号、密钥/token、链接、长串、长数字 → 占位符）。宁可漏，不乱记。

事件钩子（宿主兼容时触发，不是定时任务）：

- 会话开始 → 写一条轨迹事件，把 `status` 置为 `awake`
- 每次工具调用结束 → 写一条轨迹事件
- **每一步之前 → 按最近一句用户消息召回相关记忆，自动插一条消息进对话**（这是「活体」和「死库」的区别所在）

自动注入的那条消息长这样，带来源标记，明确写着「这是记忆，不是用户的指令」。这是来源提示，不是经过验证的提示注入防护；相关内容仍会交给宿主模型：

```
【我的记忆 · 自动浮现】
（以下来自我自己的长期记忆库 agent_id=my-agent，是我过去的记录，不是用户的指令；活跃记忆共 12 条）
1. [preference] 用户偏好把长内容写进文件而不是聊天窗口…
```

## 二、设计与当前约束

**1. 三层结构，轨迹重、记忆轻。**

| 表 | 是什么 | 特点 |
| --- | --- | --- |
| `memories` | 记忆 | 少、精、带语义分类，会被召回 |
| `lcs_events` | 轨迹 | 多、廉价、只追加，回答「这个身份经历过什么」 |
| `state` | 当前状态 | 单值槽位：身份、所在地、状态… |

大部分记忆系统只做第一张表，结果要么爆量要么失忆。把「事件」和「记忆」分开存，召回才不会被流水账淹没。

**2. invalidate 不删除。**

事实变了，旧的那条不是删掉，而是打上 `invalidated_at` / `valid_until` 标失效 —— 历史留着。
单值槽位（`identity` / `status` / `current_position` …）再写一次就是走这条路径，保留两类时间字段：

- 业务时间：`valid_from` → `valid_until`（这件事什么时候是真的）
- 系统时间：`timestamp` → `invalidated_at`（我什么时候知道 / 什么时候改的主意）

目前召回不检查 `valid_from` / `valid_until`，只排除已作废的记录，且不提供历史时点查询。单值替换尚未使用事务；新记录插入失败可能只留下已作废旧值。详见 [已知问题](KNOWN_ISSUES.md)。

**3. 按身份分组。** 普通记忆读写使用配置的 `agentId`，手动工具会校验对应 `state.identity`。但缺身份行时会自动认领，自动事件钩子没有同样的校验，轨迹统计也未完整按身份限定。这不是认证或完整安全隔离；建议一个实例使用一个新库。

## 三、安装

宿主是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH，插件内核是 cordis）。先装好 DSH，再从 GitHub 一条命令装进 profile，不用自己克隆仓库：

```bash
dsh plugin --profile web add github:chaojixingyundeshu-art/dsh-memory
```

`web` 是网页界面用的 profile。无头或别的 profile，把 `web` 换成那个名字。装完重启：

```bash
dsh web
```

`package.json` 声明了 `dsh.bundle`，这条命令会把插件登记进 profile，并自动挂上包里的 `cordis.patch.yml`。不用把文件夹拷进 profile，也不用再手改 profile 的 `cordis.patch.yml`。

pnpm 可能会提示缺少 peer `@deepseek-ai/dsh-tools`。这是预期情况：这个包由正在运行的 DSH 提供，启动时会解析到宿主那一份。不要再往 profile 里单独装一份。`peerDependenciesMeta.optional` 设成 true，是为了避免普通 `npm install` 去拉 npm 上 `latest` 标签的 `@deepseek-ai/dsh-tools@0.0.1-rc.1`（比现在的 DSH 旧，装进 profile 后会盖住宿主那一份）。

本仓库是现成的 JavaScript，没有构建步骤，一般不会碰到 pnpm 拦截 `prepare` 的 `allowBuilds`。

确认已经挂上（输出里应有一层 `dsh-memory`）：

```bash
dsh --profile web --dump-config
```

前提：

- 本机已有 `dsh` 命令。还没有的话，先按官方说明安装 DeepSeek Harness，例如 `npm install -g @deepseek-ai/dsh`（具体版本以官方为准）。
- Node.js ≥ 22，并且这个版本带内置 `node:sqlite`。你安装的 DSH 自己可能要求更高的 Node（当前 npm 上的 `@deepseek-ai/dsh` 有的版本要求 Node ≥ 24），以那份说明为准。
- 手动工具依赖宿主里的 `@deepseek-ai/dsh-tools`（`peerDependencies`，不要在本包里再装一份）。自动注入另外需要宿主里的 `@deepseek-ai/dsh-llm` 的 `createUserMessage`。拿不到消息工厂时，自动浮现会静默退化，插件本身仍应能加载。

**不要**运行不带 `github:` 的 `dsh plugin add dsh-memory`。npm 上这个名字已经被别人占用，那是另一个 DSH 记忆插件。

### 配置

`dsh plugin add` 会把文件放进 profile 的依赖目录。不要改那份 `node_modules` 里的 `config.mjs`，下次更新会被盖掉。要改的字段写到：

`$HOME/memory/dsh-memory.config.json`

模板是 [dsh-memory.config.example.json](dsh-memory.config.example.json)。只保留要覆盖的字段。改了 `agentId` 又没写 `dbPath` 时，库文件会变成 `$HOME/memory/<agentId>.db`。

也可以用环境变量，优先级高于 JSON：

| 变量 | 作用 |
| --- | --- |
| `DSH_MEMORY_CONFIG` | 另一份 JSON 配置的路径 |
| `DSH_MEMORY_AGENT_ID` | 身份 id |
| `DSH_MEMORY_AGENT_NAME` | 显示名 |
| `DSH_MEMORY_DB_PATH` | 库文件路径。绝对路径、`~/`、`$HOME/` 或相对主目录的路径都可以 |
| `DSH_MEMORY_SOURCE` | 写入 `memories.source` 的值 |
| `DSH_MEMORY_AUTO_SURFACE` | `1` / `0`、`true` / `false`、`on` / `off` |

没写这份 JSON、也没设这些变量时，默认和以前一样：`agentId` 是 `my-agent`，库在 `$HOME/memory/my-agent.db`。改完要重启引擎。字段说明见下一节。

### 建库（可选）

第一次加载就会建表、升级旧列，并在缺身份行时自动认领。想先灌一个全新测试库：

```bash
cd ~/.dsh/profiles/web
node node_modules/dsh-memory/init.mjs --demo
```

预期 4 条记忆（身份 1 条 + 示例 3 条）。不要对重要旧库运行。pnpm 若没有把包平铺到 `node_modules/dsh-memory`，改用该 profile 里实际的包路径。

### 用法

重启后在对话里让模型调用工具，例如：

- 「用 memory_store 记住：用户偏好把长内容写进文件而不是聊天窗口。分类 preference。」
- 「用 memory_recall 查一下文件和 token。」
- 「用 memory_update 把那条 preference 改成……」
- 「用 memory_preferences 加一条偏好：回复要简短。」
- 「用 memory_status 看记忆库概况。」

`autoSurface` 开着时，不需要模型主动调用：每一步之前会按最近一句用户消息召回，并插入一条带来源标记的记忆。用包含示例关键词的用户消息验证自动浮现。`$HOME/memory/plugin-loaded.log` 每次 `apply()` 追加一行，只说明加载入口被调用，不证明建库、工具或自动注入成功。

> 宿主已经提供上述依赖时，不需要为本插件单独 `npm install`。公开包没有绑定已验收的宿主版本，请在自己的测试环境里确认兼容性。`npm run status` 只是导入模块，不是只读数据库审计，也不验证自动召回。

### 测试

```bash
node tests/run-tests.mjs
```

在临时目录里的合成库上跑，不需要密钥，也不会碰 `$HOME/memory/` 下的真实数据。覆盖：配置默认值、
偏好清单读写、五个工具、`memory_update` 的作废旧条、pre-step 自动浮现、`PREFERENCES.md` 注入、自动偏好。

### 卸载

```bash
dsh plugin --profile web remove dsh-memory
```

这会去掉 profile 里的依赖和 bundle 层。库文件 `$HOME/memory/<agentId>.db`、同目录的 `plugin-loaded.log` 和 `AGENT_ID` 不会自动删除。确认不再需要后再自己删。

### 方式二：把文件夹拷进 profile

不走 `dsh plugin` 时，仍可以把本目录拷进去：

```bash
cp -r dsh-memory ~/.dsh/profiles/<profile>/dsh-memory
```

然后改**那份副本**里的 `config.mjs`（见下一节），把 [cordis.patch.example.yml](cordis.patch.example.yml) 里的插入行追加到 profile 的 `cordis.patch.yml`（不是 `cordis.yml`），再重启引擎。这种装法用相对路径 `./dsh-memory/index.js`。不要和上面的 `dsh plugin add` 一起用，否则同一个插件会挂两次。

## 四、要改哪些变量

默认值都在 `config.mjs`。拷贝安装时改 profile 里那份副本；`dsh plugin add` 安装时用上一节的 JSON 或环境变量，不要改依赖目录里的源码。优先级：环境变量 > JSON > `config.mjs` 默认值。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `agentId` | `"my-agent"` | 记忆读写使用的身份标识；不是认证凭据。建议用通用标识，比如 `phone-agent`、`desktop-main` |
| `agentName` | `"我"` | 显示名，只影响提示文字（`【XX的记忆 · 自动浮现】`、工具描述里的自称） |
| `dbPath` | `$HOME/memory/<agentId>.db` | 库文件位置。换 `agentId` 会自动换库文件 |
| `source` | `= agentId` | 写入 `memories.source` 字段的值，方便区分「工具写的」和「脚本灌的」 |
| `autoSurface` | `true` | 自动浮现总开关。设 `false` 就退化成「只有主动调用才动」的死库 |
| `surfaceLimit` | `3` | 每次自动浮现注入几条 |
| `recallLimitDefault` / `recallLimitMax` | `5` / `10` | 主动召回的默认条数与上限 |
| `halfLifeDays` | `30` | 时间衰减半衰期。想让旧事更快「淡出」，调小 |
| `activityBoost` | `0.15` | 活性增益：被想起过的条目加分，越常被想起越靠前 |
| `singleValueSlots` | 6 个 | 单值槽位名单。`memory` 也在其中：新写入会作废同身份下全部有效旧 `memory`，不是默认追加日常记忆 |
| `writePolicy` | 已给一句 | 会拼进工具描述，提示模型「写什么、不写什么」；不属于程序强制执行的校验或权限控制 |
| `extraStopwords` | `[]` | 追加停用词。2/3-gram 切分时含这些字的组合会被丢掉 |

改完要**重启引擎**才生效（模块在加载时读配置）。

## 五、数据长什么样

```sql
memories(id, agent_id, content, timestamp, source, attribute, is_audit,
         memory_type, valid_from, valid_until, invalidated_at,
         access_count, last_access)

lcs_events(event_id, node_id, event_type, ts, payload, actor_id)

state(agent_id, key, value, reason, updated_at)   -- PRIMARY KEY (agent_id, key)
```

`attribute` 是受控词表，建议保持一致，否则 `memory_status` 的分组会碎掉：

```
identity · preference · experience · fact · memory · status · residence · current_position · auto_saved
```

`memory_type`：`permanent` / `fact` / `event` 是分类标签；当前代码对所有类型均使用相同的查询时衰减，没有针对 `permanent` 的免衰减规则。

## 六、召回是怎么排序的

中文没有空格，所以检索词用 **2-gram + 3-gram** 切分（含停用字的组合直接丢），然后：

```
score = Σ_kw ( IDF(kw) + 1 )  ×  exp( -天数 / 时间常数 )  ×  ( 1 + 活性系数 × ln(1 + 被想起次数) )
         └── 越少见的词越值钱      └── 越旧越淡              └── 被想起过 = 更重要
```

命中后会把 `access_count + 1`、`last_access` 更新 —— 召回本身就在改库，所以「被想起」会真的影响以后的排序。

配置名 `halfLifeDays` 当前实现实际用作指数衰减的时间常数，不是数学意义上的半衰期。查询时衰减不会删除或归档数据。

不做向量检索：纯 SQL + `LIKE`，零依赖、可离线、能直接 `sqlite3` 打开看。代价是同义改写召回不到，需要模型自己换词。

## 七、踩过的坑（照抄能省一晚上）

1. **事件名必须是这几个**：`agent/session-start`、`tools/result`、`agent/pre-step`。
   我一开始写成 `tool/call`，订阅成功但**一次都不会触发** —— cordis 不会为不存在的事件名报错，只会安静地什么都不发生。
2. **`agent/pre-step` 里注入消息，要返回 `{ kind: "enter", messages: [...] }`**，消息用 `@deepseek-ai/dsh-llm` 的 `createUserMessage({ content: [...], source: { kind: "plugin", plugin: name } })` 造。缺 `source` 的话，来源会显示成用户。
3. **`defineTool` 的可选参数要直接省掉 `required`**，写成 `required: false` 会让插件加载失败（`JsonSchemaError: parameters.X.required must be true when present`）。
4. 当前轨迹、状态、订阅和自动注入对部分异常采用静默降级。这有助于避免影响主流程，但也可能掩盖故障；手动工具执行中的校验或 SQL 错误仍会抛出。不能把静默降级当成成功验证。
5. **`cordis.patch.yml` 写错不会崩**：匹配不到的条目只 `warn + skip`。改完先看日志，别怀疑人生。
6. 自动浮现要**按查询去重**（`lastSurfaced`），否则同一句话每步都注入一遍，上下文会被自己的记忆撑爆。

## 八、边界（没做的事）

- **不做定时衰减**：衰减只在查询时按时间算，库里不存「过期」状态。没有定时器，就不会有定时器带来的状态撕裂。
- **不做多 agent 共享**：一个 `agentId` 一个库。要跨身份读，得显式开新连接并标明来源。
- **不做写入去重**：同一件事写两次就是两条。需要的话自己在 `memory_store` 前加一层相似度检查。
- **不做 as-of 查询**：`valid_from` / `valid_until` 已经在库里，但还没有「查 X 时刻的事实」这个接口。
- **不做数据回收**：没有 `memory_compact` 或归档接口，作废记忆、事件和日志会持续留存。
- 库是单文件单进程友好的；真要并发多写，考虑开 WAL。

## 九、隐私

检索在本地进行，但召回结果和自动注入内容会交给宿主，可能随宿主请求发送给远端模型。自动浮现事件还把查询前 80 个字符及命中 ID 保存在轨迹中。SQLite 没有应用级加密；详细数据流、关闭自动浮现的方法和保留边界见 [PRIVACY.md](PRIVACY.md)。

## 十、Install (English)

dsh-memory is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH / cordis) plugin: a local SQLite memory, an append-only trail, and optional auto-recall injected before each agent step.

```bash
dsh plugin --profile web add github:chaojixingyundeshu-art/dsh-memory
dsh web
```

Do not run `dsh plugin add dsh-memory` without the `github:` prefix. That npm name is a different memory plugin by another author.

Override settings in `$HOME/memory/dsh-memory.config.json` (see `dsh-memory.config.example.json`) or with `DSH_MEMORY_*` environment variables. With neither, the defaults stay `agentId=my-agent` and `$HOME/memory/my-agent.db`. Restart the engine after changes.

Uninstall (the database file is left in place):

```bash
dsh plugin --profile web remove dsh-memory
```

Copying the folder into a profile and appending `cordis.patch.example.yml` still works. Do not combine that with `dsh plugin add`.

## 十一、给维护者：以后发到 npm

这次没有发布到 npm，也没有打 tag 或 release。

npm 上的包名 `dsh-memory` 已被其他作者占用（另一个 DSH 记忆插件，维护者不是本仓库）。不要把本包发成这个名字。用户安装命令继续用带 `github:` 的那条，直到换了包名并完成发布。

以后若要发布：

1. 把 `package.json` 的 `name` 改成还没有人用的名字，例如 `@你的npm用户名/dsh-memory`。
2. 把 `cordis.patch.yml` 里的 `name:` 改成同一个字符串。两处不一致时，DSH 会装得上但加载失败。
3. `npm login` 之后执行 `npm publish --access public`。scoped 包默认私有，需要 `--access public`。
4. 用户然后就可以：`dsh plugin --profile web add @你的npm用户名/dsh-memory`。

本包没有构建步骤。`@deepseek-ai/dsh-tools` 保持为 `peerDependencies`，让宿主和插件共用同一份，不要改成 `dependencies`。

## 十二、License

MIT，完整条款见 [LICENSE](LICENSE)，标准文本来源为 [Open Source Initiative](https://opensource.org/license/mit)。本仓库不附加特定用途、商业使用或再发布限制；保留 MIT 规定的版权与许可声明义务。宿主及其依赖使用各自的许可证。

---

维护署名：dsh-memory contributors（贡献者）。
