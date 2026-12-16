# 潮汐湾 · 大世界类酒馆 AI RP 游戏

按 `architecture_implementation_blueprint.md` 从零实现的 TypeScript 版本：确定性世界引擎 + 三层角色卡配置 + 树形对话与分支快照 + 关系/情绪/记忆/承诺 + 8 槽位提示词编译 + OpenAI 兼容流式网关 + 乐观锁异步结算 + 可直接游玩的网页 UI。

- 运行时：Node.js ≥ 22.5（使用内置 `node:sqlite`，零原生依赖）
- 运行依赖：**0**（仅 devDependencies：typescript、@types/node）
- 测试：`npm test`，共 **81** 项单元/集成测试（批次 1–7 全部覆盖）
- 默认地址：`http://127.0.0.1:8787`

---

## 1. 快速开始

```powershell
cd G:\RP小游戏
npm install --cache .npm-cache      # 仅安装 typescript 与 @types/node
npm run build
npm test                            # 81 项测试
npm start                           # 启动网页服务，默认 http://127.0.0.1:8787
```

没有配置模型时，服务自动使用 `MockGateway`（离线演示）：固定示例回复 + 关键词抽取，仍会完整走时间推进、关系/情绪/记忆/承诺结算与快照分支逻辑，适合先体验玩法与调试 UI。

### 接入真实 LLM（OpenAI 兼容接口）

服务端读取以下环境变量（PowerShell 示例）：

```powershell
$env:RP_LLM_PROVIDER='openai'
$env:RP_LLM_BASE_URL='https://api.openai.com/v1'   # 或任意 OpenAI 兼容网关，如 Ollama / vLLM / DeepSeek 等
$env:RP_LLM_API_KEY='sk-...'
$env:RP_LLM_MODEL='gpt-4o-mini'
$env:RP_LLM_EXTRACTION_MODEL='gpt-4o-mini'          # 可选，抽取用轻量模型；缺省与主模型相同
npm start
```

其他环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `RP_PORT` | `8787` | 监听端口 |
| `RP_HOST` | `127.0.0.1` | 监听地址 |
| `RP_DB_PATH` | `data/rp.sqlite` | SQLite 存档文件 |
| `RP_LLM_TIMEOUT_MS` | `180000` | 主回复/抽取请求超时 |
| `RP_MOCK_DELAY_MS` | `20` | Mock 流式分片延迟（设为 0 可关闭） |
| `RP_ROOT` | 自动推断为项目根 | 资源根目录（`data/` 与 `src/ui/` 所在处） |

> 如果 `RP_LLM_PROVIDER=openai` 但缺少 `RP_LLM_BASE_URL` 或 `RP_LLM_MODEL`，服务会打印警告并回退到 Mock 模式。

重置所有存档（先停服务）：

```powershell
npm run data:reset
```

---

## 2. 玩法与界面

界面为暗色三栏布局：顶部是世界时钟、等待预设与待结算徽标；左侧是流式聊天与回复版本控制；右侧是「地图 / 手机 / 调试台」三个页签；角色标签可点击打开查看弹窗。

1. **开始界面**：选择世界「潮汐湾」，勾选角色（林夏、周予），创建存档；或继续/删除已有存档。
2. **对话**：
   - 双通道：`面对面`（只能与同处一地的角色对话）与 `手机`（任意有手机号的角色，受其作息影响）。
   - 流式回复逐字显示；回复完成后服务端异步抽取并结算时间、关系、情绪、记忆、承诺、剧情标记。
   - 每层回复支持 **重抽回复**、**◀ 版本 ▶ 切换**、**回滚到此楼**（之后的楼层保留为冷分支）。
   - 玩家出戏消息（`(OOC: …)`、`（出戏）`、`【系统提示】`、元指令等）由 OOC 守卫识别：不推进剧情、不结算、不调用抽取器。
   - 对方睡觉时发送手机消息会被引擎直接拦截，不唤起模型。
3. **地图**：按行政区展示全部地点/区域，显示营业时间、准入原因、步行/公交耗时；点击按钮移动（跨午夜营业时间如老港酒馆 20:00–次日 02:00 正确处理）。私人地点需要对应角色信任达标或邀请标记。
4. **手机**：联系人状态（在线/忙碌/睡眠中）、进行中的承诺、目标时间与地点；点击“发消息”切换通道与对象。
5. **等待时间**：等待 15 分钟 / 1 小时 / 吃个饭 / 睡到明早 07:00 / 睡 8 小时；推进后刷新 NPC 行动切片并结算承诺（履行/过期）。
6. **角色查看**：点击地图上的角色标签，查看此刻行动、场景氛围、所在地点、步行距离与路线、关系、情绪（类 GTA 切视角）。
7. **调试台**：查看完整快照状态、八维属性、阶段防抖状态、情绪、约定覆盖、承诺、记忆、事件账本、快照链（关键帧/Patch），以及**最近一次编译的提示词**（8 槽位、Token 预算、裁剪情况与完整 messages）。
8. **实时更新**：服务端通过 SSE `/api/events` 推送 `STATE_SETTLED` / `WORLD_TICK` / `SWIPE_COMPLETED`，界面自动刷新。

---

## 3. 目录结构与蓝图批次对照

```text
src/
  types/schema.ts                         # 全部类型契约
  utils/time.ts, seeded_rng.ts            # 绝对分钟、跨零点区间、确定性 PRNG
  core/card_loader/merge.ts, loader.ts    # 三层 Deep Merge + Schema 校验
  core/card_loader/world_loader.ts        # 世界配置校验加载
  core/world_clock/clock.ts               # 世界时钟、天气、日期/星期
  core/world_map/map.ts                   # 层级地图、Dijkstra、营业/准入
  modules/npc_autonomy/engine.ts          # 5 步优先级行动切片、地点别名
  core/storage/sqlite_repo.ts             # 5 张表仓储、关键帧/Patch 快照
  core/storage/json_patch.ts              # RFC6902 子集 diff/apply
  core/chat_tree/tree.ts                  # 树形对话、Swipe、回滚、历史
  modules/ooc_guard/guard.ts              # 出戏检测、回复清洗
  modules/relationship/engine.ts          # 关系公式、阶段防抖、反噬
  modules/emotion/engine.ts               # 情绪衰减与融合
  modules/memory/store.ts                 # 记忆检索、承诺与 Override 联动
  modules/lorebook/matcher.ts             # 最近 2 轮世界书匹配
  modules/prompt_compiler/compiler.ts     # 8 槽位编译与裁剪
  core/llm_gateway/gateway.ts             # OpenAI 兼容 SSE + JSON 抽取降级 + Mock
  core/assets/asset_provider.ts           # 文件资产加载
  core/kernel/kernel.ts                   # GameKernel 9 方法与乐观锁
  ui/index.html, app.js, style.css        # 网页界面（零构建、原生 JS）
  server.ts                               # HTTP API + NDJSON 流 + SSE + 静态资源
data/
  worlds/bluewhale/world.json             # 示例世界「潮汐湾」
  cards/base_young/                       # 模板卡（extends 继承）
  cards/char_lin/, cards/char_zhou/       # 示例角色卡（card.json + persona.md + schedule.json）
tests/                                    # 81 项 node:test 测试
```

批次对应：

| 批次 | 文件 | 测试文件 |
| --- | --- | --- |
| 1 类型与工具 | `src/types/schema.ts`, `src/utils/time.ts`, `src/utils/seeded_rng.ts` | `tests/time.test.ts`, `tests/seeded_rng.test.ts` |
| 2 配置加载 | `src/core/card_loader/merge.ts`, `loader.ts`, `world_loader.ts` | `tests/config_loader.test.ts` |
| 3 大世界底座 | `world_clock/clock.ts`, `world_map/map.ts`, `npc_autonomy/engine.ts` | `tests/world_engine.test.ts` |
| 4 存储与对话树 | `storage/sqlite_repo.ts`, `storage/json_patch.ts`, `chat_tree/tree.ts` | `tests/storage_tree.test.ts` |
| 5 关系与情绪 | `ooc_guard/guard.ts`, `relationship/engine.ts`, `emotion/engine.ts` | `tests/relationship_emotion.test.ts` |
| 6 记忆与提示词 | `memory/store.ts`, `lorebook/matcher.ts`, `prompt_compiler/compiler.ts` | `tests/memory_prompt.test.ts` |
| 7 网关与主控 | `llm_gateway/gateway.ts`, `kernel/kernel.ts` | `tests/gateway.test.ts`, `tests/kernel.test.ts` |
| 8 界面接入 | `src/ui/*`, `src/server.ts` | 通过 HTTP 集成脚本验证（见第 8 节） |

---

## 4. 核心实现说明

### 4.1 双时间与确定性

- 一切有效期、日程、承诺、冷却比较使用 `abs_minutes = (day - 1) * 1440 + time_minutes`；`time_minutes` 只用于展示与每日固定日程匹配。
- `isTimeInRange` 支持 `start > end` 跨零点、`start === end` 视为全天、`end = 1440` 表示到当天结束。
- 天气/随机行动全部由 `hashSeed(...)` + `mulberry32` 驱动；天气在跨日或跨时段时按 `weather_rules` 抽签，`seedSalt` 使用 `world_id` 或 `session_id`。
- `WorldClock.advanceTime` 的分钟数四舍五入、负数按 0；星期随 `daysCrossed` 推进。

### 4.2 地图与 NPC 自主

- 图节点为行政区 + 地点；zone 解析到所属 place。同地点 0 分钟，同 place 1 分钟，其余按 `mode` 在图上 Dijkstra（`transit_minutes ?? walk_minutes`，支持 `directed`）。
- `canEnter` 先校验营业时间，再校验 `permission_required`：对应角色 `trust >= min_trust` **或** 命中 `or_flags` 之一。
- `resolveCharacterSlice` 严格 5 步：有效期内复用 → `ScheduleOverride` → 固定作息 → 种子加权随机池 → `@home` 保底。
- 地点别名：`@home/@workplace/@favorite_cafe` 查 `location_anchors`；`@player_district_public` 在玩家所在行政区取 `privacy != private` 且当前开放的地点按确定性种子随机选；额外支持 `@player_location`。
- 加权条件支持：时段、天气、星期、关系上下限、剧情标记、地点是否开放、玩家位置。

### 4.3 关系公式（蓝图提到的 v2.0 公式落地版本）

仓库中只有 v1.0 关系系统 JSON 与蓝图伪代码；以下为按蓝图要求固化并可通过 `world.json` 的 `rules.relationship` 覆盖的确定性公式：

```text
delta = base_delta × importance × confidence_scale × personality_modifier × state_modifier × repetition_modifier
```

- `importance` 钳制 0.5–2.0；`confidence` 低于 `confidence_floor(0.45)` 丢弃，高于 `confidence_full(0.75)` 不衰减，缺证据时置信度 ×0.7。
- 人格修正由事件规则的 `personality_key` 决定；负面事件取 `2 - 值`（低宽恕度放大伤害）。例如：`emotional_support/keep_promise/shared_success → trust_building_speed`，`jealousy_trigger → jealousy_sensitivity`，`romantic_interaction/relationship_confirmed → romantic_openness`，`betrayal/breakup → forgiveness_tendency`（反向）。
- `state_modifier`：正向 `1.25 - 当前值/200`，负向 `0.75 + 当前值/200`。
- 重复修正（窗口 `repetition_window_turns=6` 回合，按回合号）：正向 `[1, 0.6, 0.3, 0.15]`，超出为 0；负向 `[1, 1.15, 1.3, 1.45, 1.5]`。
- 单项上限：普通 5、重大 15；最终钳制 0–100 并保留 1 位小数。`candidate_targets` 一律忽略。
- 阶段机：升级需连续 `upgrade_streak(2)` 次满足更高阶段；普通降级需连续 `downgrade_streak(3)` 次不满足；背叛/分手等重大负面或信任/安全感跌破阈值（默认 20）触发 `backlash` 并立即降级。
- 白名单事件：`emotional_support, keep_promise, remember_preference, shared_success, public_humiliation, betrayal, romantic_interaction, jealousy_trigger, relationship_confirmed, major_shared_experience, romantic_tension, apology, boundary_respect, breakup`（前 8 个来自关系 JSON，其余用于剧情标记与阶段门槛）。
- 同轮同类型事件去重（保留 `importance×confidence` 最高者）；账本只记录有非零增量的结算事件。

### 4.4 情绪、记忆、承诺、提示词

- 情绪：按回合衰减（`decay_per_turn=8`），低于 `clear_threshold(5)` 或持续回合耗尽回到中性；同主情绪按 `same_emotion_blend=0.4` 融合；更强的新情绪覆盖并把旧主情绪降为次要情绪。
- 记忆检索：当前地点锚定最多 2 条（排除在“其他记忆”之外避免重复），其余按标签命中 + 情感权重 + 时效取最多 2 条，并按角色隔离。
- 承诺：`create` 生成 `PromiseRecord` 并写入对应角色的 `ScheduleOverride`（最高优先级，约定时间自动出现在约定地点）；`fulfill/cancel/break` 更新状态并清理 Override；世界推进时，若玩家与角色同时出现在约定地点的时间窗内则 `kept`，超时则 `expired`。玩家守约时额外结算 `keep_promise` 事件。
- 提示词：严格按 8 槽位组装；槽位 1–4 永不裁剪；先按默认预算裁剪 5–7 槽位，总预算不足时按“历史 → 记忆/世界书 → 承诺”的顺序裁剪；历史从最早楼层滑动截断，剩余预算报告在 `slot_reports`。
- 通道差异：面对面允许环境/动作描写；手机只允许消息/通话语言并提示忙碌/睡眠状态。
- Token 估算为确定性启发式（CJK 1 token/字，其余 1/4 token/字，向上取整），便于测试与预算控制。

### 4.5 持久化与并发

- 5 张表严格按蓝图建表：`sessions / turn_nodes / swipe_branches / snapshots / event_ledger`。
- **唯一扩展列**：`sessions.current_snapshot_id`。用于在“还没有对话时的移动/等待”与“对话楼层快照切换”之间权威追踪当前快照，避免异步分支切换产生指针歧义；旧库启动时会自动 `ALTER TABLE` 补列。
- 快照：首次及之后每 10 次提交为关键帧，其余存 RFC6902 子集补丁（add/remove/replace）；`getSnapshotState` 沿 `base_snapshot_id` 链回溯应用补丁。
- 乐观锁票据：`{ session_id, turn_id, swipe_id, base_snapshot_id }`。抽取返回后若活跃指针仍指向该 turn+swipe，则提交新快照、写账本并推送 `STATE_SETTLED`；若 swipe 仍存在但已非活跃（重抽/切换/回滚/发下一条超时），则只静默更新该冷分支的 `snapshot_after_id`，不覆盖当前状态、不写账本；若 swipe 已删除则丢弃结果。
- 发送新消息或重抽前等待上一轮锁最多 `1500ms`（可配置），超时基于 `snapshot_before` 继续，聊天不会卡死。等待计时器不使用 `unref`，避免测试/关闭时出现悬挂 Promise。
- 生成/结算期间禁止公共的 `movePlayer / advanceTime`（抛出 `KernelError(code=BUSY)`），但允许重抽/切换/回滚，由乐观锁保证一致性；界面通过待结算徽标与请求排队避免冲突。
- 冷分支快照仍会写入 `snapshots` 表，之后切回该版本可正常恢复。

---

## 5. GameKernel 的 9 个标准方法

```ts
createSession(worldId: string, charIds: string[]): CreateSessionResult            // 同步
getDashboardState(sessionId: string): DashboardState                              // 同步、只读
movePlayer(sessionId: string, targetLocId: string, mode?: 'walk'|'transit'): MovePlayerResult // 同步
advanceTime(sessionId: string, minutesOrPreset: number|AdvancePreset): AdvanceTimeResult       // 同步
inspectCharacter(sessionId: string, charId: string): InspectCharacterResult       // 同步、只读
sendMessage(sessionId: string, req: SendMessageRequest): Promise<SendMessageResult> // 流 + 异步结算
swipeReply(sessionId: string, turnId: number): Promise<SwipeResult>                // 流 + 异步结算
switchSwipe(sessionId: string, turnId: number, index: number): SwitchSwipeResult  // 同步
rollbackToTurn(sessionId: string, turnId: number, options?: { delete_descendants?: boolean }): RollbackResult // 同步
```

- `sendMessage` 返回 `{ stream, completion, settlement, meta... }`：`stream` 为回复文本异步迭代器；`completion` 在最终文本写入 Swipe 后 resolve；`settlement` 在抽取+规则结算+乐观锁提交后 resolve（状态 `settled | cold_branch | discarded | failed`）。
- `rollbackToTurn` 默认恢复目标楼层活跃分支的 `snapshot_after`，后续楼层保留为冷分支；传 `{ delete_descendants: true }` 表示“删楼”（物理删除后代与对应 Swipe）。
- 测试可注入 `clock`、`idGenerator`、`gateway`、`AssetProvider`、`maxWaitForIdleMs`。
- 事件回调：构造参数 `onSettled(result)` 每次结算都会调用；`kernel.subscribe(listener)` 订阅 `STATE_SETTLED / WORLD_TICK / SWIPE_COMPLETED`。

---

## 6. HTTP API（`src/server.ts`）

所有接口都是同源 JSON/NDJSON；界面只调用这些接口。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 服务状态与 LLM 模式 |
| GET | `/api/catalog` | 世界列表与可玩角色卡 |
| GET | `/api/sessions` | 存档列表 |
| POST | `/api/sessions` | `{ worldId, charIds }` 创建存档 |
| DELETE | `/api/session/:id` | 删除存档 |
| GET | `/api/session/:id/dashboard` | 仪表盘 |
| GET | `/api/session/:id/chat` | 活跃对话路径（含每层所有 Swipe 文本） |
| GET | `/api/session/:id/map` | 地图数据（地点/zones/营业/准入/耗时/角色位置） |
| GET | `/api/session/:id/debug` | 调试台完整状态、账本、快照链、提示词 |
| GET | `/api/session/:id/character/:charId` | 角色查看/距离路线 |
| POST | `/api/session/:id/move` | `{ location_id, mode }` |
| POST | `/api/session/:id/advance` | `{ minutes }` 或 `{ preset }` |
| POST | `/api/session/:id/message` | `{ text, channel, target_character_ids }` → NDJSON 流 |
| POST | `/api/session/:id/turn/:turnId/swipe` | 重抽 → NDJSON 流 |
| POST | `/api/session/:id/turn/:turnId/switch` | `{ index }` 切换版本 |
| POST | `/api/session/:id/rollback` | `{ turn_id, delete_descendants? }` 回滚/删楼 |
| GET | `/api/events` | SSE：`STATE_SETTLED / WORLD_TICK / SWIPE_COMPLETED` |

NDJSON 流事件：`meta → delta* → completion → settlement → done`，出错时为 `error`。前端解析完整行，兼容分片换行。

---

## 7. 示例数据

- 世界：`data/worlds/bluewhale/world.json`
  - 3 个行政区、10 个地点（含 zones）、20 条边；
  - 跨零点营业的老港酒馆（1200→120）；
  - 需要信任/邀请的私人地点（林夏公寓 trust 50 / `invited_to_lin_home`，周予住处 trust 45 / `invited_to_zhou_home`）；
  - 6 个时段、按天气转移矩阵；世界级默认角色卡配置、关系规则、提示词预算。
- 角色卡：
  - `base_young`：模板卡（`meta.template` 指向自身，不出现在可选角色列表）；
  - `char_lin` 林夏：`extends: ["base_young"]`，persona.md + schedule.json（11 条固定作息 + 6 条随机行动）+ 2 条世界书 + 2 个秘密 + 记忆种子 + 自定义事件合并演示；
  - `char_zhou` 周予：第二张可攻略角色卡，8 条固定作息 + 6 条随机行动。
- 合并演示点：`fixed_routines`（按 `routine_id`）、`custom_events`（按 `key`）、`enabled_modules`（字符串数组整体覆盖）、`relationship_overrides.personality_modifiers`（嵌套对象深度合并）、`location_anchors`（对象合并）。

新增角色：在 `data/cards/<card_id>/` 下放 `card.json`（可带 `extends`）、`persona.md`、`schedule.json`；重启服务后 `/api/catalog` 自动列出（需要 `connection` 内角色 ID 会被 `createSession` 加载）。

---

## 8. 测试与验证

```text
npm test
# 81 tests, 81 pass
```

覆盖要点：

- 时间：绝对分钟往返、跨零点/全天区间、时段匹配、星期推进、格式；
- 随机：PRNG 复现、加权选择、duration 范围、`fork`；
- 配置：Deep Merge 唯一键数组合并、字符串数组覆盖、模板继承、缺失父卡/循环/校验失败、模板卡过滤、示例世界校验；
- 世界：时钟推进/天气种子、Dijkstra 层内耗时与公交回退、开放时间、准入 trust/or_flags、NPC 5 步优先级、防瞬移、Override 跨午夜、别名回退；
- 存储：5 表、会话 CRUD、账本过滤、25 次快照关键帧策略（第 0/10/20 次）、JSON Patch 往返、Swipe 切换/回滚/删楼、历史回溯；
- 关系/情绪：OOC 守卫、置信度门控、证据降权、同轮去重、普通/重大上限、正/负重复序列、反噬阈值、升级/降级防抖、required_flags；
- 记忆/提示词：检索排序、角色隔离、承诺 create/fulfill/cancel/break、Override 联动、最近 2 轮世界书、8 槽位顺序、双通道与睡眠提示、裁剪优先级、固定槽位不裁剪、按预算裁剪；
- 网关：解析容错、字段规整、Mock 流式与关键词抽取、真实 HTTP 本地假服务 SSE/非流式/抽取降级/HTTP 错误/Abort；
- Kernel：创建/仪表盘/移动与营业拦截、完整对话闭环（关系/情绪/记忆/承诺/标记/账本/快照）、Swipe 竞态冷分支、发下一条等锁超时、OOC 与混合 OOC、睡眠拦截、忙碌禁令、等待预设、inspect、rollback/分叉/删楼、错误输入。

另外用本地 HTTP 集成脚本验证了完整链路（静态资源、catalog、session、dashboard、advance、message NDJSON、chat、debug、swipe、switch、phone message、rollback、move、禁止进入、inspect、删除会话）全部通过。

---

## 9. 与蓝图的有意差异 / 假设

1. **数据库**：使用 Node.js 22 内置 `node:sqlite`（无原生编译依赖），表结构按蓝图 5 表，唯一新增 `sessions.current_snapshot_id` 列（用于权威追踪当前快照，避免移动/等待与异步分支之间的指针歧义）。
2. **关系“v2.0 公式”**：蓝图未提供完整 v2.0 文档，本实现按蓝图伪代码 + 仓库内 v1.0 JSON 的事件效果落地了第 4.3 节的确定性公式，并允许世界配置覆盖阈值/乘数/阶段规则。
3. **回滚语义**：默认回滚保留后续楼层为冷分支；物理“删楼”通过可选参数 `delete_descendants` 提供（UI 默认走保留冷分支）。
4. **多目标对话**：当前版本回复生成、关系/记忆抽取聚焦第一个目标角色；其余 `target_character_ids` 仍记录在楼层并参与“玩家履行约定”的承诺结算。多角色同场分角色抽取属于后续扩展。
5. **等待/生成并发**：`movePlayer/advanceTime` 在生成或结算进行中抛 `BUSY`；`sendMessage/swipeReply` 会最多等待 1500ms 后继续，保证“重抽/连发”路径不被卡死。
6. **Mock 模式**：仅用于离线演示（示例回复 + 关键词抽取），不代表真实模型效果；正式游戏请设置 OpenAI 兼容配置。
7. **提示词缓存**：`getPromptDebug` 为进程内缓存（最多 200 条），服务重启后仅保留新生成的提示词；状态/账本/快照全部持久化。
8. **前端**：零构建原生 JS，无框架；不包含账号/多人/鉴权，默认只监听 `127.0.0.1`。

---

## 10. 常用脚本

```powershell
npm run build       # tsc → dist/
npm run typecheck   # 仅类型检查
npm test            # 构建并跑 81 项测试
npm start           # node dist/src/server.js
npm run data:reset  # 删除 data/rp.sqlite*（先停服务）
```

服务端启动日志会打印地址、SQLite 路径与 LLM 模式；Mock 模式会提示如何切换到真实模型。
