# Agent Console 开发指南

在仓库根目录使用 Node.js 24 和 pnpm 11.22.0。启动、设备配对、终端和任务调度的使用方式见 [README](README.md)。

## 界面开发

开发或评审 `apps/web` 时使用 Impeccable，先对照工作台的用户流程和现有组件。调整布局或样式时，用相同视口的前后截图核对变化范围。新环境可安装项目使用的 [Impeccable 技能 4.1.1](https://github.com/pbakaus/impeccable/tree/skill-v4.1.1/.agents/skills/impeccable)。[工作台产品背景](docs/PRODUCT.md)

- `pnpm lint:ui` 使用锁定版本的 Impeccable CLI 扫描工作台源码和入口 HTML。
- `pnpm check:ui` 运行设计检查，准备无头 Chromium，再从真实浏览器入口验证工作台。测试服务会自动构建前端。
- 布局、键盘焦点、终端输入或任务状态发生变化时，从相应页面走通用户操作并检查结果。

## 本地验证

运行 `pnpm typecheck` 检查工作区类型，运行 `pnpm test` 执行组件和集成测试。单独构建 Web 使用 `pnpm build`。

浏览器回归需要 macOS 或 Linux、Python 3 和 tmux。测试会创建临时节点和 Git 工作区，通过测试 Agent 验证设备授权、终端重连、任务委派、工作流交付及实时输出。桌面和手机场景均使用无头 Chromium。
