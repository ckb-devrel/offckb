# OffCKB 合约部署与发布管理方案

本文是待评审方案。方案覆盖 CKB 合约代码的首次部署、升级、迁入、查询、确认和恢复，兼容 `offckb v0.5.1` 存量项目迁入，并以 [#597](https://github.com/ckb-devrel/offckb/issues/597) 的实际场景（沿用现有 Rust 合约，完成 Devnet 部署、Pudge Testnet Type ID 升级以及 `@ckb-ccc/core` 直接消费导出产物）作为首期验收基准。

## 1. 产品决策

**Devnet、Testnet 和 Mainnet 共用一套 OffCKB 命令、一套部署记录和同一个 `ckb-cli` 部署插件。** OffCKB 管项目、网络选择、审批、状态、提交校验和产物导出。`ckb-cli` 适配器负责通过上游 CLI 构建、签名部署交易（以及在需要时协助提交）。网络差异体现在每一步的授权和执行方式。

| 用户 | 要完成的事 | 产品体验 |
| --- | --- | --- |
| 本地开发者 | 改完代码后马上跑测试 | Devnet 一条命令部署或升级，测试与 CCC 客户端直接消费导出的脚本与 `cellDeps` |
| 联调团队 | 查询当前测试版本，演练主网升级 | Testnet 支持快捷部署和分步发布，共用部署历史、状态查询、余额检查和恢复命令 |
| 主网维护者 | 让审批人看清将要发生的变更，发布后核对结果 | Mainnet 分步准备、审阅、签名和提交。支持导入已上线的合约，后续在同一项目管理 |

首版支持单代码 Cell、普通部署、Type ID 首发及升级。主网写入首发覆盖经过端到端验证的单签路径，并把一种受支持的常用多签配置纳入主网升级验收。硬件签名、自定义锁、多合约原子发布、dep group 自动编排、业务状态迁移和合约业务权限管理另行扩展。已知依赖可以作为发布计划输入，并随发布结果导出。

部署体验改进（`accounts`、`system-scripts` 纯 JSON 导出、产物过滤、相对路径）与插件独立发行拆开交付，先用固定单版本 `ckb-cli` 跑通核心链路，再推进多版本分发。

## 2. 三网的用户流程

命令为拟议界面。项目配置保存稳定的 `contractId`、构建产物路径（相对项目根目录）、依赖和非敏感的网络设置。所有查询支持 `--json`，自动化使用结构化状态。

```sh
offckb accounts --network testnet --with-balance
offckb system-scripts --network devnet --export-style ccc --output <file>
offckb contract import --network testnet --migration <file>
offckb contract deploy counter --network devnet
offckb contract upgrade counter --network testnet
offckb contract prepare upgrade counter --network testnet
offckb contract prepare deploy counter --network mainnet
offckb contract status <release-id>
offckb contract history counter --network mainnet
```

`offckb system-scripts --network devnet --export-style ccc` 已有实现，当前缺口是 stdout 带标题文本而非可直接导入的纯 JSON，以及 `--output` 会忽略显式传入的 `--network` 和 `--export-style`（同时需同步更新 `README.md` 中过期的 `--list` 示例）。为兼容现有脚手架及 v4 测试模板（如读取 `systemScripts.devnet.<name>.script`），文件模式明确分为三种：**（1）裸 `-o`**（未显式传 `--network` 和 `--export-style`）保留原有的多网 `NetworkSystemScripts` 结构；**（2）仅显式传 `--network <net>`**（或同时显式传 `--export-style system`）输出该单网的 **`SystemScriptsRecord`** JSON 对象；**（3）显式传 `--export-style ccc|lumos`** 输出对应格式的纯 JSON 对象（未显式传 `--network` 时使用 `devnet`）。 [系统脚本命令](../src/cmd/system-scripts.ts) · [CLI 入口](../src/cli.ts) · [账户列表命令](../src/cmd/accounts.ts)

| 环节 | Devnet | Testnet | Mainnet |
| --- | --- | --- | --- |
| 选择网络 | 默认使用当前工作区的普通 Devnet | 显式选择 Testnet | 显式选择受信的 Mainnet RPC 配置 |
| 准备 | 用预置、仅限 Devnet 的测试账户生成交易 | 用选定账户生成交易，输出完整产物清单、容量拆解与费用 | 显示从待签交易解码的摘要，验证当前代码 Cell、控制锁、资金来源、依赖和费用上限 |
| 签名与提交 | 一条命令完成，CI 可直接执行 | 快捷流程确认后执行（内置公开 key 需显式确认），分步模式可演练外部签名 | 拒绝内置公开 key。审阅后在独立签名环境使用同一插件，回传后由有权发布的人显式提交 |
| 确认与结果 | 等待本地确认，写出测试依赖 | 按交易哈希续查，达到确认要求后导出 | 独立核对交易、区块和输出。达到生产确认策略后更新当前版本与可用依赖 |

快捷命令只是把内部步骤串起来，每一步仍保存同样的记录。分步流程的签名人和发布人可使用相同的 OffCKB 命令界面，例如 `offckb contract sign --plan <file>` 和 `offckb contract submit <release-id>`。在开发工作站执行准备和审阅，在独立环境执行签名。Testnet 的分步模式用同一份发布文件格式。

### 产物选择、`prepare` 预算清单与相对路径

- 优先按项目配置中显式指定的合约产物路径选取文件。
- 目录扫描模式默认识别受支持的 **ELF 二进制**和内置 JS 模板使用的 **`.bc` 字节码**，默认跳过 `*.debug`、`*.dSYM`、`*.pdb` 及其他非合约文件，并提供 `--only` / `--exclude` 覆盖选项。当前 `isBinaryFile` 仅检查是否存在大于 127 的字节，且 `deploy` 的 `500 KiB` 上限虽能丢弃 #597 中的 21 MiB `.debug` 文件，但较小的调试文件仍可能入选；若改为仅识别 ELF，则会误伤内置 JS 模板的 `.bc` 产物。 [文件检测实现](../src/util/fs.ts) · [当前 deploy 过滤](../src/cmd/deploy.ts) · [v4 JS 模板部署脚本](../templates/v4/base-template/scripts/deploy.js)
- `prepare` 输出结构化的产物清单和容量预算，供人审阅和自动化校验：选中项、跳过项及跳过原因、内容哈希（`dataHash`）、**完整 Cell 最低容量**（含 data、capacity、lock 及可选 type script）、**实际输出容量**和**手续费**。不再将仅按 data 字节计算的数值作为预算容量展示。 [当前 migration 容量计算](../src/deploy/index.ts)
- 项目内产物在配置、计划和导出记录中保存**相对明确基准（项目根目录）的路径**，避免写入本机绝对路径泄露目录结构或破坏团队/CI 复现。 [当前 deployment.toml 写入](../src/deploy/toml.ts)

### 账户策略与 Type ID 控制锁

- 签名者分类以**实际私钥是否命中内置公开 key 集合**为准，直接复用 `BUILT_IN_DEV_KEYS`，而不是仅按参数来源打印 `Using custom private key`。**Mainnet 无条件拒绝内置公开 key**；Testnet 使用内置公开 key 必须给出明确风险警告并要求显式确认。 [内置 key 检测实现](../src/util/fork-safety.ts)
- Type ID 升级**默认保留链上当前 live code Cell 的控制锁**。只有用户显式请求更换控制锁时，才允许写入新锁，并在审阅摘要中单独高亮新旧锁差异且要求二次确认。注意当前 SDK 的 `upgradeTypeIdScript` 会直接使用本次签名者的锁构造新代码 Cell，新流程需要显式改正这一默认行为。 [当前 Type ID 升级实现](../src/sdk/ckb.ts)

### 存量 v0.5.1 部署迁入（`import`）

旧版 `deploy --type-id` 按输出目录、网络和二进制文件名查 `migrations/*.json`，改名或找不到记录就会退回首次部署。 [当前 migration 查找](../src/deploy/migration.ts)

- `contract import` 支持三种定位线索：代码 Cell outpoint、Type ID 链上定位信息，或旧版 `migrations/*.json`（及可选的 `deployment.toml`）。
- OffCKB 先校验目标网络、交易、代码数据、Type ID、控制锁和 Cell 存活状态，再绑定稳定的 `contractId` 并写入新记录。
- 迁入后记录稳定 `contractId` 与相对产物路径、旧 migration 名称/别名、`exportKey` 及 Type ID 的映射。在存在托管记录的项目中，**所有指向共享输出的旧命令 `offckb deploy`（无论是否带 `--type-id`，含目录模式批量部署）**都必须在**构建或广播任何交易之前，先对批次内全部目标完成预检**——因为当前 `deployBinaries` 顺序上链且 `saveArtifacts` 在整批完成后才执行，若逐个检查可能出现“B 已上链、A 被拒绝导致整批中止且 B 的记录丢失”。通用预检首先核验 `exportKey`/旧名称归属（拒绝与任何已纳管合约 `exportKey` 或别名冲突的目标），保证普通无 `--type-id` 新部署（如内置 v4 模板）仍可正常执行；对于 `--type-id` 目标再额外按以下顺序判定，任一目标被拒绝则整批零写入中止：
  1. 命中已纳管合约（含更新后的产物路径或旧别名）时，**拒绝写入并提示改用 `offckb contract upgrade <contractId>`**，避免双份历史分叉。
  2. 未命中托管映射、但匹配到**无歧义且通过核验的未纳管旧 migration 记录**（例如部分迁入项目中故意保留为旧版的合约 B）时，**允许走旧升级路径**，但必须复用同一套**广播前预失效与提交意图持久化**、共享导出器与输出锁（不能仅在确认后复用最终导出）。
  3. 既未命中托管映射、也没有匹配的已核验旧记录（例如改名后未更新配置，或目标存在歧义）时，**默认 fail-closed 中止**，要求先更新配置中的产物路径、或显式使用首次部署流程，避免误走全新 Type ID 首发。
- 用户可通过 `list`、`status` 和 `history` 区分链上当前版本、本地最新计划、未确认发布以及当前是否具备可用 `cellDeps`。

## 3. 演进现有插件接口

当前 `ckb-cli` 描述文件声明 `devnet-read`，通过 `${devnet.rpcUrl}` 注入只读网关，并把 `CKB_CLI_HOME` 指向持久化插件目录 `${plugin.dataPath}`。插件上下文、权限集合和描述文件模板变量均以 Devnet 为中心，且 `assertPluginCompatible` 对 `binary` 插件直接跳过兼容检查。实现时需同步演进描述文件、插件上下文、权限/模板校验、RPC 网关和核心部署路径。 [描述文件](../tools/ckb-cli.json) · [插件上下文](../src/plugins/context.ts) · [描述文件校验](../src/plugins/tool-descriptor.ts) · [清单与兼容检查](../src/plugins/manifest.ts) · [RPC 网关](../src/plugins/broker.ts) · [核心部署](../src/deploy/index.ts)

### 能力声明、运行上下文和返回结果

| 层 | 拟议接口 | 处理责任 |
| --- | --- | --- |
| 描述文件 | 声明协议版本、宿主兼容范围、支持的操作、资产清单和平台 | 扩展 `tool-descriptor.ts` 的 `BINDINGS` 与 `manifest.ts` 的权限/兼容检查；安装器与运行器共同验证 |
| 结构化操作 | 首版提供 `prepareTransaction`、`signTransaction`（及可选的 `submitTransaction`） | 合约命令通过现有插件运行器发起操作，`ckb-cli` 适配器将操作映射到上游命令 |
| 调用上下文 | `operation`、`requestId`、目标网络、链身份、限时 RPC 地址及本次允许的文件和交易 | 由宿主生成。插件声明代表能力，实际调用权限由宿主和发布状态决定 |
| 返回结果 | 带协议版本、请求 ID、操作结果及错误码的结构化数据 | 宿主验证格式和语义后更新部署记录。人类日志输出到 stderr |

协议可复用现有的临时上下文文件。大文件通过本次操作的工作目录传递，控制消息走版本化 JSON。准备操作输出待签交易、依赖关系和容量/费用清单；签名操作输出签名后的交易或可合并的签名产物。宿主通过可信 RPC 独立核验链上状态并写入项目记录。

协议握手发生在访问 RPC 或调用签名前。宿主核对操作、协议版本、目标链和发布 ID。错误至少区分版本不兼容、权限不足、网络错配、输入失效、签名未齐、非签名字段被篡改和提交结果未知。确认、导入和恢复沿用协议及项目记录，查询操作可由宿主直接读链。

适配器封装上游 `gen-txs`、`sign-txs`、`apply-txs` 等命令及版本差异，优先使用机器可读产物。具体参数、RPC 方法和签名产物由端到端测试确认。CLI 文本输出可用于诊断。Fiber 主网升级已有分开审阅构建产物、收集签名和提交的公开实践。 [ckb-cli 发行说明](https://github.com/nervosnetwork/ckb-cli/releases) · [Fiber 主网升级](https://github.com/nervosnetwork/fiber-scripts/pull/34)

### 权限、文件边界与提交路径

- **准备**使用目标网络的只读 RPC。宿主管理端点和认证信息，仅转发适配器实测需要的方法。准备阶段可以发现缺少本地索引或节点状态滞后，并给出可操作的错误。
- **签名**按环境使用隔离的签名账户。主网私钥留在团队的签名环境，OffCKB 项目、普通进程及 CI 只传递待签包、签名产物和公开结果。签名所需的只读数据来自经核对的发布包或受信 RPC。
- **提交由宿主优先直接执行**：为确保提交策略由宿主强制执行而不是依赖原生插件行为，**推荐在宿主校验完签名产物和发布计划后，直接通过可信 RPC 广播已验证的交易**，并持久化提交意图和逐笔结果。若后续确需经插件提交，必须为提交路径配置独立的请求体上限、方法白名单（`broker.ts` 当前的 `READ_METHODS` 不含 `send_transaction`）和超时策略（当前 `RPC_DEADLINE_MS` 为 5 秒）。
- **大交易请求体上限**：当前 `broker.ts` 将请求体限制为 `256 KiB`（超限返回 HTTP 413），而现有 `deploy` 允许最高 `500 KiB` 的二进制（hex 编码后仅数据即接近 `1 MiB`，尚未计入 JSON 包络）。复用旧上限会直接拒绝合法部署。无论是宿主直发还是独立提交代理，都必须明确一个能容纳最大支持序列化交易及 JSON 开销的有界上限。
- **链识别**同时看用户选定的端点和链信息。公链核对已知创世哈希、可信端点配置及正常同步状态。Fork Devnet 可能沿用公链创世哈希，仍按本地 fork 处理。普通 Devnet 用工作区实例标识区分重置前后的记录。首版的 Devnet 快捷写入只针对普通本地链。

### 文件契约 vs 强制隔离边界

需要明确区分“协议约定”与“OS 强制边界”：

1. **约定交接文件**：每次操作在临时工作目录（`pluginHome()/tmp/run-*`）内交换请求、待签/签名交易和结果文件，项目记录仅由宿主写入。
2. **持久化插件目录**：当前 `tools/ckb-cli.json` 将 `CKB_CLI_HOME` 指向 `${plugin.dataPath}`，位于临时工作目录之外。方案须明确列出生产签名环境允许访问的持久化目录（如签名账户库），并与测试账户目录物理隔离。
3. **OS 强隔离边界**：二进制插件当前按用户权限原生执行，不存在 OS 沙箱；临时工作目录只是交接约定而非写入边界。RPC 网关只能约束经过网关的请求。主网隔离依赖独立的签名机和发布环境（审核通过的插件制品、专用系统账户和受控出站连接）。同一套操作协议保留未来接入 OS 沙箱执行器的能力。 [二进制工具运行边界](binary-tools.md#native-binary-tool-plugins)

## 4. 插件独立发行与升级

本节定义稳定后的分发目标；首期验证阶段先固定单个 `ckb-cli` 版本完成端到端闭环（见第 7 节），再推进独立发行和多版本并存安装。

- **产品入口**沿用 `offckb plugin install ckb-cli`、`plugin install ckb-cli@<版本>`、`plugin list`、`plugin which`、`plugin remove`。普通安装从官方插件渠道解析推荐兼容版本，显式版本适合团队复现。官方目录提供发现入口和信任根。
- **制品**由独立发行的适配器与匹配的上游平台二进制组成。发布清单列出插件版本、上游 `ckb-cli` 版本、平台、资产摘要、协议兼容范围和已验证的签名能力。清单通过受信的发行身份签名，安装器校验签名、摘要、有效期和兼容范围。离线安装使用同一签名清单和制品。
- **升级**由用户主动触发，验证通过后原子切换。现有插件存储继续由插件身份管理，测试账户与生产签名环境分开。更新失败保留原安装。每次发布固化协议、插件版本、二进制版本和制品摘要，跨进程继续发布时核对这些身份。团队可以显式安装并审核历史版本，自动解析拒绝过期或回退的元数据。

当前仅支持随 release 固定的 catalog 和本地目录安装（`isToolSource` 只接受本地目录），尚无远程独立分发渠道。独立渠道增加签名元数据和分发解析，继续复用现有注册、平台选择、制品验证和原子切换生命周期。 [OffCKB 二进制插件生命周期](binary-tools.md) · [TUF 更新安全模型](https://theupdateframework.io/docs/security/)

首选以一个受管理的包安装适配器入口和对应的 `ckb-cli`。当前从下载到安装的路径均假设单文件可执行体，需要同步扩展 `tool-install.ts`（显式包内普通文件清单与校验）、`native.ts`（`planPlatformsInstall` / `planLocalInstall` 的单文件 `entry`/`binName` 假设）及 `manifest.ts`。适配器按已验证的包内路径调用 `ckb-cli`，保证运行的二进制与发布记录中的制品一致。 [当前归档提取实现](../src/plugins/tool-install.ts) · [原生安装流程](../src/plugins/native.ts)

## 5. 部署记录、当前版本和恢复

项目配置定义稳定的 `contractId`，合约显示名和二进制文件名可以变化。发布记录按项目、合约、网络身份和 `releaseId` 关联。主网和测试网各自保存 Type ID、代码 Cell 及网络绑定。导出的脚本配置可由已确认记录重新生成。

| 记录 | 包含内容 |
| --- | --- |
| 合约定义 | 稳定标识 `contractId`、相对路径的构建产物、部署模式、已声明的依赖和预期控制锁 |
| 发布计划 | 目标链、动作、旧代码 Cell、预期新输出（含默认保留或显式变更的控制锁）、全部待签交易和依赖顺序、规范化审批摘要、代码哈希 `dataHash`、完整 Cell 最低容量、实际输出容量、资金和找零、费用上限、插件版本及制品摘要 |
| 执行记录 | 每笔交易的哈希、广播尝试、确认进度、失败原因、区块引用，以及审阅和签名产物的标识 |
| 当前版本与依赖可用性 | 最后一条已核验确认的发布记录、Type ID（适用时）、`codeHash`、`hashType`、`dataHash`、`cellDeps`，以及当前依赖可用状态（`usable` / `unavailable` 及原因） |

容量字段统一以十进制或十六进制字符串（shannons）存储，避免沿用 JS `number` 假设。

主流程为 **已准备 → 已审阅 → 已签名 → 已尝试提交 → 已上链 → 已确认**。快捷模式按策略自动完成可自动执行的步骤。交易已上链但尚未达到确认要求时，界面分开展示。RPC 超时或返回未知时进入「待核对」。输入已被消费或计划失效时进入「需重新准备」。链重组导致确认状态回退时重新核对链上版本，并暂停基于旧 outpoint 发起下一次升级。 [CKB 交易状态定义](https://github.com/nervosnetwork/ckb/blob/develop/util/jsonrpc-types/src/blockchain.rs)

### 区分“最后确认记录”与“当前可用 `cellDeps`”

Type ID 升级一旦上链，旧代码 Cell 即已被花费，但新代码 Cell 可能尚未达到要求的确认深度；发生链重组时同理。

- **保留历史记录**：最后一条已确认发布记录不会因为旧 Cell 被花费或新交易未确认而被删除。
- **双产物清晰分工**：`scripts.json` 定位为**仅包含当前可用（`usable`）条目的兼容导出**；同时在同目录维护带版本的状态元数据文件（如 `deployments-status.json`），记录每个合约的最后确认版本、当前依赖可用状态（`usable` / `unavailable`）及具体原因（如 `replacement_unconfirmed`、`reorg_rollback`、`cell_spent`、`export_interrupted`），供 CLI 与自动化读取原因。
- **无新发布时也对账刷新，并规定失效前置、原子发布顺序与防读裂契约**：
  - **提交前预失效、保守恢复与旧记录回填**：对宿主发起或放行的旧路径 Type ID 升级，必须在**广播交易前**先持久化提交意图（记录在同目录状态元数据中并关联 `txHash`/`exportKey`，旧路径无需托管 `releaseId` 也可用 `offckb contract status --network <net>` 发现并对账）并刷新导出（先从 `scripts.json` 移除旧条目，再在状态元数据标为 `upgrade_pending`），避免“交易已生效但进程在首次导出替换前中断”导致两个旧文件仍然自洽却继续暴露已花费依赖。**只要原交易仍处于待确认、结果未知或仍有可能生效（含意图已落盘但提交进程尚未返回/确认），就必须保持 `upgrade_pending`，不得因旧 Cell 暂时仍存活而提前恢复旧条目**；仅在对账明确证实原提交**不可能生效**（如确定性拒收、过期或完成协调取消）且旧 Cell 仍存活时，才允许恢复旧条目。**若放行的旧路径升级已确认上链但进程在 `saveArtifacts` 前中断，对账恢复必须在解除 `upgrade_pending` 和放行下一次升级之前，幂等地回填该合约的旧版 `migrations/*.json` 与 `deployment.toml`**，防止下次旧升级继续读取过期 migration 历史。若在 OffCKB 之外发生链上花费，仅在对账（`status` / 恢复 / 下次准备）后反映最新状态。
  - **原子发布顺序与校验读端**：刷新时**先原子替换 `scripts.json`，再原子更新 `deployments-status.json`**，使不校验代次的裸 JSON 读端也不会在两步之间看到陈旧已花费 outpoint（最坏情况是状态文件暂时滞后，待对账补齐）。同时，状态元数据携带单调递增的 **`generation` 以及对应 `scripts.json` 的内容摘要（SHA-256）**；经校验的读端一旦检测到代次/摘要不一致（`split_export`）须判定导出不可信并触发对账修复。未经校验的裸 JSON 读端仅获得 `scripts.json` 优先替换与提交前预失效提供的保证。
- **禁止提前晋升**：不得为了保持导出文件非空而将未确认的新代码 Cell 提前晋升为当前确认版本。

### 恢复、并发与 `scripts.json` 导出

- 广播前持久化原始交易标识和提交意图。进程中断、RPC 断连或插件报错后，`status` 先查询原交易和相关输入，确认已有结果再决定是否重试。重试同一个发布只使用此前批准的交易。需要换输入、费率、控制锁或二进制时重新准备和审阅。
- 每笔交易独立记录。一个批次部分提交成功时，保留成功项和待核对项，后续按依赖顺序继续。准备和提交阶段都复查升级输入，处理其他进程在链上先完成升级的情况。
- **双层并发控制**：记录写入使用原子更新，并以**合约级锁**保护单合约发布状态与输入竞争；共享导出文件（如 `scripts.json`）必须另外按**输出路径加锁或使用 revision 校验**串行化“全量重算 + 原子替换”，避免两个不同合约并发发布时较旧快照覆盖较新快照。
- **兼容导出键（`exportKey`）、原子预占与旧别名清理**：旧版写入器使用产物 basename（包含 `.bc` 等扩展名）作为导出键，内置 v4 工具链直接消费该键。`contract import` 须在托管记录中保存兼容字段 `exportKey`，**默认取已核验的旧记录键名**（即便 `contractId` 不同也不改变导出键）。同一网络/输出路径下每个 `exportKey` 必须**唯一且归属明确**：所有权校验与持久化预占必须在**同一个网络/输出路径锁（或原子 revision 校验）内一次完成**，拒绝与其它托管合约或已核验未纳管旧合约的键冲突，避免两个不同合约并发各自校验通过并同时落盘；显式更改 `exportKey` 后，导出器仅在**该废弃别名仍归属原合约（未被新合约接管）**时才将其从导出中移除，避免误删其它合约条目或残留过期副本。
- **部分迁入项目的统一导出策略与修复整网覆盖**：当前 `generateScriptInfoJsonFile` 会直接用 `existingScripts[network] = myScriptsRecord` 覆盖整个网络条目，导致单独部署合约 B 抹掉合约 A。 [当前 scripts.json 写入](../src/deploy/script.ts) 新实现要求**新旧部署路径共用同一个导出器和输出路径锁**：若同网络仍存在未迁入的旧合约（如仅迁入 A、B 仍为旧记录），重建 `scripts.json[network]` 时只按当前可用的已确认托管记录更新已纳管条目（按 `exportKey`），并**保留经核验的未纳管条目**（禁止任一路径整网清空对方），或由项目显式要求全部迁入后再开启纯托管导出。同时在 `ScriptInfo` 与导出器中兼容新增可选字段 `dataHash`，保留现有 `codeHash` 与 `hashType` 语义，方便消费端同时支持 `type` 和固定 `data2` 校验。历史版本作为新的恢复发布输入，仍按当前链上状态和授权执行。 [脚本类型定义](../src/scripts/type.ts) · [当前依赖导出实现](../src/scripts/util.ts)

## 6. Mainnet 发布校验

审阅页面或终端摘要要从实际待签交易解码，展示目标链、全部输入和输出、代码内容哈希（`dataHash`）、旧与新代码 Cell、Type ID、控制锁（**若与旧 Cell 不同则单独高亮并二次确认**）、签名门槛、依赖、找零、完整 Cell 最低容量、实际输出容量和费用。审批关联完整的待签交易集合、交易顺序和目标网络，并记录预期签名方式。签名环境独立校验发布包，提交前再次复查交易、签名门槛、当前输入状态、费用约束和目标链。

### 规范化审批摘要与签名变更白名单

CKB 的交易哈希（`txHash`）不覆盖 `witnesses`，仅比对 `txHash` 无法防止签名产物在交接过程中篡改 witness 数据。

- 发布计划定义**规范化审批摘要（canonical approval digest）**，同时承诺完整的原始交易体和**非签名 witness 数据**。
- 在签名交接和提交前，宿主按首发支持的锁方案（单签及选定的多签配置）逐笔校验：**除指定的签名字段槽位外，原始交易体和其余 witness 字节均未发生变化**。任何非签名字段差异直接拒绝提交。

首版用可核验的发布包和签名产物完成角色交接。签名人负责核对自己收到的交易，发布人核对将要提交的完整结果。项目中的状态记录用于协作和追踪，链上锁脚本执行实际的签名门槛。团队需要独立的组织审批时，审批凭证随发布包移交，并由发布环境验证批准者身份与计划摘要。

发布包包含所需的二进制或可验证的制品引用，审批人可对照构建产物。生产团队可选择为确认深度和审批角色设置项目策略。发布后使用受信 Mainnet 端点查回交易、区块和 live Cell，检查代码哈希、Type ID、控制锁和 outpoint 是否与计划一致，再更新生产当前版本和可用 `cellDeps`。结果未核验时保留待核对状态。

## 7. 实施顺序与验收

| 阶段 | 交付 | 通过条件 |
| --- | --- | --- |
| **零、先行 DX 改进** | `accounts --network <network> [--with-balance]`（支持 `devnet`、`testnet`、`mainnet`）；`system-scripts` 纯 JSON 输出并明确 `--output` 的三种模式（裸 `-o` 保持多网 `NetworkSystemScripts`；仅 `--network` 或 `system` 样式输出单网 `SystemScriptsRecord`；`ccc`/`lumos` 样式输出对应纯 JSON；同步修正过期 README 示例）；产物默认识别 ELF 与 `.bc` 并跳过调试文件、相对路径、内置 key 告警与完整 Cell 容量预览 | 可在单条命令内查 Pudge 账户余额，**分别验证裸 `-o`、仅 `--network testnet -o` 以及 `--network devnet --export-style ccc -o` 的输出结构正确且 CCC 可直接导入**；`build/release` 下大小 `.debug` 文件均被默认跳过并说明原因；未修改的内置 v4 JS 模板（`.bc`）仍可正常部署 |
| **一、单版本技术验证（#597 首期验收）** | 固定单个 `ckb-cli` 版本，实现通用操作协议、适配器与宿主直发提交（或明确上限的提交通道）；同步交付最小单网托管记录、`contract import`（保留兼容 `exportKey` 并在同一输出锁内原子预占）、整批预检的旧 `deploy` 守卫（所有模式检查 `exportKey` 归属，`--type-id` 额外执行路由判定）、Type ID 默认保留原控制锁及内置 key 策略、共享输出锁导出器（托管与放行的旧升级路径共用提交前预失效、`contract status --network <net>` 可发现并对账无 `releaseId` 的旧意图及幂等回填旧记录、先替换 `scripts.json` 再更新状态元数据、支持 `generation`/摘要校验读端、可选 `dataHash`、未纳管条目保留，以及最小的旧 Cell 已花费/新交易未确认失效对账） | 以 #597 的双合约 v0.5.1 项目完成：Devnet 部署、导入 A（保留 B、默认 `exportKey` 不变），验证普通无 `--type-id` 旧 `deploy` 撞 A 键被预检拒绝、改名路径与混合批次预检（放行的 B 排在被拒绝的 A 之前时整批零写入中止；单独升级 B 放行并执行提交前预失效；未映射路径 fail-closed）、`exportKey` 改名冲突拒绝以及两种命令顺序下 `scripts.json` 不互抹；分别验证三个状态点：（a）两次原子替换之间中断时 `scripts.json` 不暴露旧依赖且校验读端检出 `split_export`；（b）广播后、后续刷新前中断（两文件代次一致）以及原提交仍待确认/未知或未返回时执行 `status` 对账，均保持 `upgrade_pending` 且不提前恢复旧条目；（c）**放行的旧升级 B 已确认但 `saveArtifacts` 未落盘时，经 `status --network` 对账能幂等回填 B 的旧 `migrations/*.json` 后再解除 `upgrade_pending`**；在 Pudge 完成 Type ID 升级（Type ID 保持、控制锁默认不变、outpoint 更新），CCC 直接消费导出产物；确认从结构化文件恢复交易而非推断终端文案 |
| **二、测试部署管理与独立分发** | 完整三网共用记录、双层并发锁、完整确认/reorg 对账刷新与自动修复、插件独立发行与多版本安装 | 同一 OffCKB 版本可显式安装两个兼容插件版本，篡改、过期及不兼容制品被拒绝；注入部分成功、确认超时、进程中断、导出中断后的自动对账修复、无新发布的确认回退、混合迁入项目 `exportKey` 重命名冲突、**两合约并发抢占同一 `exportKey` 仅一个落盘**及旧别名归属保护、重复提交、接近上限大小交易部署，以及两个不同合约并发更新同一 `scripts.json`，对账刷新后导出与链上一致；Testnet 快捷与分步路径都通过 |
| **三、主网发布** | Mainnet 只读管理、发布包、规范化审批摘要、外部签名和显式提交 | 主网等价流程先在 Testnet 验证单签和选定的多签。覆盖端点误配、本地 fork、内置公开 key 拒绝、控制锁变更单独确认、**篡改非签名 witness 字段**、旧 Cell 已被消费、签名不足、部分提交以及确认期/reorg 后无可用 `cellDeps`。经人工评审后执行真实主网验收 |

验收还应覆盖支持的平台、非交互式 CLI、项目路径带空格、费用与容量边界（明确区分完整 Cell 最低容量、实际输出容量和手续费）。发布看板记录成功或待核对的发布数量、从提交到可确认的耗时、可自动恢复的中断比例，以及 Devnet 从构建产物到可用 `cellDeps` 的耗时。首期测量这几项作为基线。

实现前需要验证三项具体依赖。第一，所选固定 `ckb-cli` 版本及后续版本的机器可读交易产物、RPC 方法和提交大小边界。第二，官方插件元数据的签名、托管及密钥轮换责任。第三，首发支持的生产节点和多签配置（含对应的 witness 签名槽位白名单）。这些验证用来确定兼容清单和正式上线范围。
