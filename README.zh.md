# Generative Protein System

> English: [README.md](./README.md)

## 简介

Generative Protein System 是面向蛋白质设计的智能体科研工作台，将结构与序列分析、科学工具、远程计算和研究记录组织在同一项目中。研究人员可以通过对话开展分析，在结构和序列视图中检查证据，并保留研究文件与分析过程，供后续工作继续使用。

支持浏览器访问，以及 Windows、macOS 和 Linux 桌面客户端。

## 安装与快速开始

### 前置条件

- Node.js 22.12+
- npm 和 Git
- 已安装 `dsh`，并可在 PATH 中找到

模型 provider、model、endpoint 和凭据在应用启动后通过工作台的
**Settings → Model** 配置。

### Web 端

安装依赖并构建 workspace 包、service 和 Web：

```bash
npm install
npm run build
npm run build -w @gps/web
```

参考 [配置示例](./services/transport-service/.env.example)，创建
`services/transport-service/.env`：

```dotenv
PROJECT_ROOT=/absolute/path/to/projects
# 可选：一个部署默认模型
MODEL_PROVIDER=deepseek-official
MODEL_NAME=deepseek-v4-flash
MODEL_API_KEY=sk-...
```

`Settings → Model` 会列出 dsh 当前实际使用的模型（直接读取 dsh 自己的配置，
无需重复设置）、可选的 `.env` 模型，以及工作台中新增的模型，用户可以从中
选择一个。切换后的模型会在下一次对话自动生效；如果当前有任务在运行，请等待
任务结束后再切换。

在两个终端分别启动 service 和 Web：

```bash
npm start -w @gps/transport-service
npm start -w @gps/web
```

打开 <http://127.0.0.1:3000>。如果 dsh 尚未配置模型，进入
**Settings → Model** 新增或选择一个模型。

自然语言结构分析还需要部署
[MolQL 工具插件](./packages/plugins/molql-tool-dsh/README.md)。外部科学服务和
远程计算分别在工作台的 MCP、HPC 设置中配置。

### 客户端

客户端需要能在 PATH 中找到 `dsh`，并安装 Git 以使用 worktree。客户端会自行
启动本地 service 和 Web 服务。

在目标操作系统构建安装包：

```bash
npm install
npm run pack -w @gps/desktop
```

安装包生成在 `apps/desktop/release`（Windows NSIS、macOS DMG、Linux
AppImage 或 DEB）。安装后直接打开即可，不需要再执行终端命令。首次使用时，
如果尚未配置模型，在 **Settings → Model** 中新增或选择。

## 主要功能

### 研究工作台

工作台将智能体对话、文件查看和研究活动集中在同一界面。中央标签页支持查看分子结构、序列比对和分析文件，侧边面板提供项目文件、子智能体、定时任务和计算作业入口，便于在对话过程中检查数据、跟踪执行进展并查看结果。

![研究工作台：对话、多序列比对与研究活动面板](./images/fig-dashboard.png)

*图 1. 研究工作台：左侧为智能体对话，中央为多序列比对视图，右侧为项目文件与研究活动面板。*

### 项目与研究记录

每个项目集中保存数据、脚本、分析结果和会话。工作分支（Worktree）用于分开探索不同的分析方案；同一工作分支中的会话使用共同的工作目录。

会话保存消息与工具调用，子智能体记录保留委派过程和结果，远程计算作业则独立保存在项目中。智能体还可维护 `PROJECT.md`，记录研究目标、进展、发现和待解决的问题，便于跨会话继续研究。

### 结构与序列分析

内置 Mol* 分子结构视图，支持通过自然语言选择、突出显示和聚焦结构区域。例如，可以要求智能体显示配体周围 4 Å 内的残基，或分析指定区域的非共价相互作用。

![自然语言请求与 MolQL 结构分析流程](./images/figure-molql.png)

*图 2. MolQL 交互流程：智能体将自然语言请求转为选择表达式，用于结构显示与几何测量。*

也可以直接在三维视图中选择残基或原子，将其引用带入对话，再进行距离、角度和二面角等测量。测量结果同时显示在对话和结构视图中。

![从结构视图选择残基并测量距离](./images/fig-molql.png)

*图 3. 交互式距离测量：在结构视图中选择残基后发起测量，结果同时显示在对话和三维视图中。*

多序列比对视图支持 Clustal、Stockholm、FASTA 和 A3M 等格式，提供保守性与 gap 分布显示，并可将序列位置引用到对话中，结合结构信息进一步分析。这些统计用于描述比对中的序列差异，不直接预测突变耐受性。

### Skills 与 MCP

Skills 为智能体提供可复用的科研操作指导，例如输入准备、工具使用和结果检查。全局 Skills 可供多个项目使用，项目 Skills 则保存当前研究的操作约定。

![通过 PubChem 检索 Skill 查询 UDP-glucose 的 SMILES](./images/fig-skill.png)

*图 4. Skills 使用示例：智能体遵循 PubChem 检索指导，查询 UDP-glucose 的 SMILES 并保存结果。*

MCP 用于接入外部工具和数据服务，例如文献检索、数据库查询和预测服务。可用能力取决于配置的服务器。Skills 和 MCP 均可通过工作台设置管理。

![通过 MCP 服务检索糖基转移酶相关文献](./images/fig-mcp.png)

*图 5. MCP 使用示例：智能体调用文献检索服务，获取糖基转移酶相关论文。*

### 远程计算

支持连接 Slurm 集群和远程 Linux 主机。智能体可以提交计算脚本或命令、查看执行状态与日志、请求取消计算，并按需传输输入和结果文件。具体科学软件需要在远端准备。

每次提交都会生成持久化的计算作业记录，保存提交内容、远程标识和执行状态。研究人员可以在工作台中检查作业，即使发起计算的会话已经结束。

![远程 Boltz 结构预测的作业记录、日志与结果](./images/fig2d.png)

*图 6. 远程计算示例：提交 Boltz 结构预测，查看计算作业记录、执行日志与返回的结果文件。*

## 许可证

Generative Protein System 采用 [Apache License 2.0](./LICENSE)。第三方依赖遵循各自的许可证。
