# microsoft_automatic_rewards（移动端）

Microsoft Rewards 自动搜索的实验性 Flutter 应用，与 `wxt/` 目录下的浏览器扩展同仓库存放，但**单独组织、独立维护**：它不随扩展一起交付，不参与扩展的版本发布，也没有对外发布的 Android/iOS 安装包。对应优化计划的 A12/F10（移动端维护基线）。

## 当前支持与维护范围

- **实验模块**：可以运行基本流程，但没有承诺的维护等级；功能或平台行为变化时可能随时失效。
- **验证状态**：仓库维护环境在 2026-11 的改动时没有可用的 Flutter 工具链，`flutter pub get`、`flutter analyze` 与 `flutter test` 均未在本地运行过。`flutter_lints` 与其唯一传递依赖 `lints` 已按 pub.dev 的真实 sha256 手工补入 `pubspec.lock`（flutter_lints 5.0.0 / lints 5.1.1，与 `pubspec.yaml` 的 `^5.0.0` 约束一致）；这是手工条目而非求解器输出，首次在有工具链的环境运行 `flutter pub get` 时如与求解结果不一致请以工具链为准重新生成。CI（`.github/workflows/ci.yml` 的 `mobile` job）已于 2026-11-08 移除 `continue-on-error` 转为阻塞：`flutter analyze` 零问题、`flutter test` 13 项通过（以步骤级日志为准）。
- **Flutter 版本已固定**：CI 固定为 `3.44.9`（3.47 之前最后一个 stable）。此前 CI 跟随 stable，3.50.1 上因 3.47 起 `flutter/material.dart`、`flutter/cupertino.dart` 的弃用提示让 `flutter analyze` 失败；待迁移到 `material_ui`/`cupertino_ui` 并重新跑通 analyze/test 后再上调版本。

## 功能（以代码为准）

- 打开目标网页（Bing 搜索）并记录进入时间与轮次
- 按设置执行搜索任务：轮次、每轮次数、间隔与随机偏移、超时
- 搜索完成后按设置延迟开始阅读任务（OAuth 授权 + Rewards 移动端接口提交），30/30 显示已完成
- 结果展示：任务进度（搜索/阅读/每日）、待确认项、最近结果（按轮次隔离、带时间与「来自上一轮」标注）
- 弹窗通知与后台保活（wakelock、闹钟）
- 设置持久化（shared_preferences）
- 脱敏诊断预览与导出（敏感字段排除）

## 本地运行

```bash
cd microsoft_rewards_app
flutter pub get
flutter analyze
flutter test
flutter build apk --release   # 仅本地构建，本仓库不发布安装包
```

## 与扩展的关系

- 移动端是实验模块：不随扩展交付，无对外安装包，CI 只做静态检查与测试
- 与扩展共享同一套任务语义（搜索轮次、阅读任务），但代码独立，改动互不联动
