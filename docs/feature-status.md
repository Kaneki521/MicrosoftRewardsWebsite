# 当前功能与验证状态

> 本表描述**现行**扩展（`wxt/`，Chrome MV3 / Firefox MV2 同源构建）与移动端的实际状态，随交付更新。`docs/ecc/` 下的各篇是 WXT 迁移前的历史设计记录，其表内说法以本篇为准。使用说明见仓库根目录 [README.md](../README.md)。
>
> 状态记录日期：2026-12-11 · 扩展版本 3.2.0。

## 验证基线

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 类型检查 | ✅ 通过 | `npm --prefix wxt run compile`（tsc --noEmit）。 |
| 扩展单元测试 | ✅ 通过 | `npm --prefix wxt run test`（Vitest，2026-12-11 为 34 个文件 403 项，覆盖后台任务、调度、识别、阅读任务、弹窗与工具函数；测试文件只放在 `entrypoints/` 子目录，避免被 wxt 当作入口）。 |
| 发布脚本夹具测试 | ✅ 通过 | 仓库根 `bash .github/scripts/publish-release.test.sh` 与 `publish-cws.test.sh`，全程用桩，不访问真实发布端点；CI 的扩展作业也会执行。 |
| CI（`ci.yml`） | ✅ 扩展作业阻塞 / ✅ 移动作业阻塞 | 扩展作业**仅在 pull request 触发**，执行夹具测试 + compile + test + 双端 build；master 推送由 `build.yml` 验证（夹具测试 + compile + test + 双端打包），`ci.yml` 绿不代表 master 检查通过。移动作业 2026-11-08 起已移除 `continue-on-error` 转为阻塞：`flutter analyze` 零问题、`flutter test` 13 项通过（以步骤级日志核实）。 |
| 真实浏览器验收 | ⚠️ 部分未做 | 弹窗保存提示、停止/重试真机流程、后台与电脑休眠唤醒、125%/150% 缩放与键盘可达性尚未完成实机验收；真实 Rewards 账号的页面兼容性与积分到账未验证。明细见 README「已知问题与验证范围」。 |

## 扩展功能（wxt/）

| 功能 | 状态 | 验证方式 |
| --- | --- | --- |
| 一键执行搜索 / 每日活动 / 领取积分，可任意组合 | ✅ | `background/`、`utils/` 单测；轮次冻结配置（`runState.ts`）。 |
| 停止本轮（含延迟导航与页面归属判定） | ✅ | `background/taskRun.test.ts`、`utils/oncePerPageRun` 相关单测；真机验收未做。 |
| 单项重试，保留其他任务的最近结果并标注轮次/时间 | ✅ | `background/taskRun.test.ts`、`popup/App.test.tsx`（最近结果与轮次标注）；阅读行的「已完成」也保留入口，点击后继续提交。 |
| 结果模型带 `runId`/`at`/结构化 `cause`/`recognizerVersion` | ✅ | `utils/runState.ts` 与 `utils/rewardsRecognition.test.ts`；识别器当前版本 v1，cause 为封闭枚举。 |
| 每日活动 / 领取识别（未登录、无待领取、结构未知等判读） | ✅ 代码内样本 | 两类夹具来源不同：真实脱敏样本仅覆盖**未登录页**（`utils/fixtures/rewards-signed-out.html`）；每日活动网格与领取弹层用**测试中构造的合成 DOM**（`utils/rewardsRecognition.test.ts`、`utils/claimFlow.test.ts`），登录后页面的识别证据以合成夹具为准，未经真实页面验证；页面改版后需补样本。 |
| 设置读写门控（读取失败禁改、保存中不接受启动、失败可重试） | ✅ | `hooks/useStorage`、`popup/App.test.tsx`；真实浏览器保存提示未核对。 |
| 每日自动执行（启动检查 + 约 6 小时闹钟 + 当日去重） | ✅ | `background/dailySchedule.test.ts`。 |
| 启动竞态收尾（不误杀启动中开始的轮次） | ✅ | `background/dailySchedule.test.ts`、`background/taskRun.test.ts`；只放弃工作线程启动前存在的轮次。 |
| 未开始任务回滚当天尝试并显示「未执行」 | ✅ | `background/taskRun.test.ts`、`popup/status.test.ts`；搜索/看板/阅读各有“已开始”证据，零工作量轮次不再占用当天自动机会。 |
| 阅读任务（OAuth 授权 + 搜索结束等待后后台分步提交，单轮上限 11 次） | ✅ 代码内 / ⚠️ 未实机 | `background/readRunner.test.ts`、`background/readApi.test.ts`、`utils/readTask.test.ts`；令牌只写 local、401 刷新一次、搜索结束后的可调等待、步骤去重与中断收尾有测试；完成只看本轮**实际到账**（提交响应里的点数与账号总分），单轮 11 次只是提交上限，`/dapi/me` 的 offer 进度已实测会停在旧满值、不作为依据。真实账号的积分到账已人工核对一次（3 分/次），自动流程未实机验收。 |
| 每日签到（`type=103` 单次请求，按 streak 与本地记录去重，每天最多 3 次尝试） | ✅ 已实机 | `background/checkinRunner.test.ts`、`background/dailySchedule.test.ts`；客户端版本号与手机 App 一致后实测 `p=5`、余额 +5 且 App 显示已签；`p=0` 时按 streak 的最近签到日期判定，不再直接视为已签。 |
| 今日积分汇总（任务进度卡片最下方，按账号总分差值统计） | ✅ 代码内 | `background/dailyPoints.test.ts`、`components/DailyPointsSummary.test.tsx`；基线为当天第一次读到的总分，整轮收尾时刷新一次。 |
| 更多活动（打开 earn 页逐张点击活动卡片，停留计时后关闭，刷新核对完成状态） | ✅ 代码内 / ⚠️ 部分实机 | `background/offersRunner.test.ts`、`utils/offerCards.test.ts`、`utils/offerFlow.test.ts`；卡片筛选规则（已完成、`rnoreward`、站外）有测试；「打开拼图页并停留即可计分」已实测（+5 分），逐张点击的完整流程未在真实账号上跑过。 |
| 脱敏诊断导出（预览后本地下载 JSON） | ✅ | `popup/diagnostics.test.ts`（白名单字段、敏感内容不导出）、`popup/App.test.tsx`（入口在高级设置、预览即导出内容）。字段：扩展版本、浏览器 User-Agent（含操作系统版本等环境信息）、轮次与调度时间、任务状态、结构化原因、识别器版本，以及阅读本轮提交次数/到账积分与 `/dapi/me` 里命中阅读 offer 的全部记录（属性只含标量，链接替换为占位符）。 |

## 发布管线

| 环节 | 状态 | 说明 |
| --- | --- | --- |
| 构建 + Release（`build.yml`） | ✅ 在用 | 同一提交完成类型检查、单测、Chrome/Firefox 打包与发布脚本夹具测试；正式版本取 `wxt/package.json` 的 `version`。 |
| Chrome 商店提审（`publish-cws.yml`） | ✅ 手动 | 只通过 `workflow_dispatch` 手动运行，不再由 `build.yml` 自动调用；`check` 读取状态，`submit` 从指定正式 Release 上传 Chrome ZIP 并提审。请求体固定 `{"publishType":"DEFAULT_PUBLISH","skipReview":false,"blockOnWarnings":true}`，审核通过后由商店自动上线。README「发布到 Chrome 网上应用店（手动，可选）」一节是现行指南。 |
| 上线记录 | 🔎 | README 记录 2026-11-04 `v3.1.4` 在 Actions 验证过 WIF 认证、读取状态、上传与提审（返回 `PENDING_REVIEW`）；自动调用已移除，商店入口保持手动。 |

## 移动端（microsoft_rewards_app/）

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 分析与测试 | ✅ CI 通过 / 本地未运行 | CI 中 `flutter analyze` 零问题、`flutter test` 13 项通过（2026-11-08 起阻塞式验证）；本地维护环境无 Flutter 工具链，从未本地运行。A12 的取消路径、常亮释放与业务测试已由 CI 证实。 |
| 发布 | ⛔ 未发布 | 无商店渠道；`.apk` 随 GitHub Release 附带的旧流程未恢复。 |
