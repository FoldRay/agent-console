# Agent Console

Agent Console 是一个单用户工作台。连接本机或另一台设备上的 Codex CLI、Claude Code 后，可以在浏览器里直接操作原生终端，也可以提交目标，让调度器分配任务，实时查看执行输出并下载结果。

## 从本机开始

准备 Node.js 24、pnpm 11.22.0 和 Git。在执行任务的设备上安装并配置要使用的 Agent CLI。交互式网页终端需要设备运行 macOS 或 Linux，并安装 Python 3 和 tmux。

在本项目根目录启动工作台。

```sh
pnpm install --frozen-lockfile
pnpm start
```

启动后直接打开命令行显示的地址，即可进入「自主协作」。默认地址为 [http://127.0.0.1:4370](http://127.0.0.1:4370)。

另开一个终端，在本项目根目录运行下面的命令，把路径换成你希望 Agent 使用的工作目录。使用 Claude Code 时将 `codex` 换为 `claude`。

```sh
pnpm connect codex /absolute/path/to/project --access both
```

| 授权选项 | 可以做什么 |
| --- | --- |
| `terminal` | 从网页新建、输入、接回设备上的原生 CLI 会话。 |
| `tasks` | 把该 Agent 和工作区发布给调度器，接收自动任务。 |
| `both` | 为同一工作区开通以上两种能力。之后可以分别撤回。 |

`connect` 从 PATH 查找 CLI，也接受 `--executable /absolute/path/to/cli`。Git 仓库建议指定仓库根目录，并先建立初始提交。普通目录也可登记。终端使用设备上已有的 CLI 登录状态，自动任务在独立工作目录中执行。任务授权默认仅允许写入声明的结果文件。需要修改代码并运行命令时，先在节点上核验受支持的原生沙箱，再按工作区授予 `workspace_development_v1`。对应命令见 `pnpm fleet agents verify-sandbox --help` 和 `pnpm fleet execution authorize --help`。

## 使用工作台

- **新建终端** 选择已授权的 Agent 和工作区。刷新网页可以接回同一 tmux 进程，结束会话后可回看保存的末屏。
- **升级 Agent CLI** 个人终端始终从登记的命令启动。升级后该命令恢复可执行，原工作区即可再开终端。在设备上运行 `pnpm fleet agents list` 查看各工作区的终端状态。如果自动任务授权需要恢复，用 `pnpm fleet agents recover <登记ID>` 查看步骤。
- **自主协作** 填写任务目标和完成标准，点击「开始协作」。调度 Agent 可以委派任务、审查结果并生成最终交付。只有一个可用资源时，可以由同一个 Agent 分别承担规划和执行。
- **工作流** 适合步骤与依赖已知的任务。选择每个步骤的职责、执行资源和输出，连接依赖后运行，下游步骤会收到上游结果。
- **运行记录** 可以查看各轮决策、任务状态、审批和产物，也可以对进行中的运行请求取消。关闭浏览器后，独立 worker 仍可推进任务。
- **任务终端** 打开侧栏「终端」，在「调度任务」点对应任务的「打开终端」。运行概览和「节点与 Agent → 平台任务」也有入口。终端只读，Agent 上报的消息、工具调用和命令结果会自动追加。向上滚动可以停下阅读，点「跟随最新输出」回到底部。刷新会接回同一任务，在任务详情选定一次执行后也可以回看。
- **命令行查看** 在执行设备运行 `pnpm fleet tasks list` 找到任务 ID，然后用 `pnpm fleet logs <任务ID>` 读取执行事件。加 `--after <上次序号>` 可从上次的位置继续读取。
- **节点诊断** 用 `pnpm fleet workspaces list` 查看可用工作区的 ID 和路径，`pnpm fleet daemon status` 查看节点连接，`pnpm fleet doctor` 检查本机环境。给查询加上 `--json` 可供脚本读取。

## 连接另一台设备

控制端仅监听回环地址。可以访问该端口的本机进程或 SSH 隧道都能操作工作台，请只向可信设备转发。以下示例从第二台设备通过 SSH 隧道连接控制端，示例假设远端设备的本地端口 4370 可用。在这台设备上安装同一项目及依赖后，分别保持隧道和节点进程运行。

```sh
ssh -N -L 4370:127.0.0.1:4370 <控制端SSH地址>
```

```sh
pnpm device
```

在第二台设备另开终端发起配对。

```sh
pnpm fleet platform pair --url http://127.0.0.1:4370 --name my-device --allow-loopback
```

在控制端的「节点与 Agent → 我的设备 → 配对设备」输入配对码，核对设备名称后点击「绑定设备」。节点会自动接入。接下来在第二台设备上授权要执行任务的工作区，工作台就能看到这个执行资源。

```sh
pnpm connect claude /absolute/path/to/project --access tasks
```

## 数据与运行

`pnpm start` 同时启动 Web/API、独立 worker 和当前实例的本地节点。设备上的 daemon 主动建立连接，执行 host 负责运行 Agent。按 Ctrl+C 关闭控制端后，用相同的数据目录和端口重新启动即可查看原有运行记录。

默认数据位于项目内的 `.agent-console/`，其中保存节点绑定、执行授权、运行记录和产物。重启时使用相同的数据目录和端口即可接回原实例。要自定义位置，可运行 `pnpm start --port 4380 --data-dir ../console-data`。为这个实例连接 Agent 时，给 `pnpm connect` 传入同一个 `--data-dir`。低层命令 `pnpm fleet` 的 `--data-dir` 以及 `pnpm device` 的位置参数都直接指向数据目录下的 `node` 子目录。

## 开发与验证

```sh
pnpm typecheck
pnpm test
pnpm check:ui
```

UI 检查使用 Impeccable 扫描前端源码，再用无头 Chromium 验证桌面和手机上的终端与调度流程。浏览器测试使用临时工作区和测试 Agent。[开发指南](AGENTS.md)
