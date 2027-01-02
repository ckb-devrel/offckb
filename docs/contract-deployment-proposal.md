# OffCKB 合约部署与发布管理方案

> 项目级部署的目标体验、公开文件与内部状态的边界、后续验收场景见[项目与合约管理的目标体验](projects-and-contracts.md)。本文保留现有部署机制与验证记录。

本文记录从 [v0.5.1](https://github.com/ckb-devrel/offckb/releases/tag/v0.5.1) 迁入的路径、当前实现和待验收项目。[#597](https://github.com/ckb-devrel/offckb/issues/597) 的验收场景是沿用已有 Rust 合约，在 Devnet 部署、在 Pudge Testnet 升级 Type ID，并通过 `@ckb-ccc/core` 直接使用导出产物。

## 当前进展

**工作树已实现三网共用的单签部署流程。** 纯 Devnet 和 Testnet 保留 `offckb deploy`，新增 `contract deploy` 和 `contract upgrade`。Mainnet 仅提供分步发布。真实写链验证只在隔离 Devnet 上完成。Pudge 和 Mainnet 的只读验证、待验收场景见第 7 节。

| 范围 | 基线与证据 | 工作树变化 |
| --- | --- | --- |
| 用户体验 | [基线 4ddb3a8](https://github.com/ckb-devrel/offckb/commit/4ddb3a893aa4fba95fc18353389dc28d10fecd22) 已含 [#600 系统脚本导出](https://github.com/ckb-devrel/offckb/pull/600)、[#601 余额查询](https://github.com/ckb-devrel/offckb/pull/601) 和 [#606 产物筛选、容量、相对路径与公开密钥告警](https://github.com/ckb-devrel/offckb/pull/606) | 修复 Devnet 未初始化时裸 `system-scripts -o` 写入空值的问题。v4 模板支持密钥文件，去掉含私钥的命令日志 |
| 部署与恢复 | 旧版用 CCC 组装交易，整批成功后才落盘。中断时可能丢失已提交的交易记录 | [命令路由](../src/deploy/commands.ts) 和 [发布流程](../src/deploy/release.ts) 共用逐笔记录、提交前撤回旧依赖和状态恢复 |
| 本地 fork | [#607](https://github.com/ckb-devrel/offckb/issues/607) 跟踪公链重放风险。[#608](https://github.com/ckb-devrel/offckb/pull/608) 包含外部密钥与输入来源保护。[#611](https://github.com/ckb-devrel/offckb/pull/611) 未包含在基线中 | 新流程拒绝 fork。旧命令在有 fork 配置时保留 SDK 检查和独立输出目录。公链流程独立[校验链身份](../src/deploy/chain.ts) |

## 1. 产品决策

[受管 ckb-cli 2.0.0](binary-tools.md#ckb-cli) 生成待签交易并签名。OffCKB 选择网络、核对交易和签名、试运行、提交、对账并生成项目记录。三个网络复用同一份计划与签名文件格式。

| 网络 | 快捷入口 | 分步发布 | 导出要求 |
| --- | --- | --- | --- |
| 纯 Devnet | 默认内置账户，一条命令部署或升级 | 可选 | 1 次确认 |
| Pudge Testnet | 新命令要求专用密钥及确认，非交互使用 `--yes` | 可按主网流程演练 | 2 次确认 |
| Mainnet | 关闭 | 明确指定网络、审阅摘要、独立签名和显式提交 | 24 次确认 |

确认数包含交易所在块。这些是当前实现的默认策略。首版支持每笔交易一个代码 Cell、标准 secp256k1 单签、普通部署、Type ID 首发和升级。控制锁和出资锁必须一致。暂不支持多签、硬件签名、完全离线签名、换锁、跨合约原子发布和 dep group 编排。

## 2. 三网的用户流程

从项目根目录执行。首次交互运行可以确认安装。CI 或 JSON 模式须提前安装。Devnet 需先运行 `offckb node`，等待首个区块和索引器就绪。

```sh
offckb plugin install ckb-cli --allow devnet-read
offckb contract deploy build/release/counter --id counter --type-id
# 重新构建后
offckb contract upgrade counter
offckb --json contract status counter

offckb accounts --network testnet --with-balance
offckb contract deploy build/release/counter --network testnet --id counter --type-id --privkey-file "$TESTNET_KEY_FILE"
offckb contract upgrade counter --network testnet --privkey-file "$TESTNET_KEY_FILE"
```

主网操作步骤见 [README](../README.md#review-and-submit-a-deployment)。公链首发准备时用 `--from` 指定地址。升级按合约 ID 或指定的历史记录定位旧 Cell。每一步都要显式指定同一个公链网络。建议先在 Testnet 以专用账户和下面的命令演练升级。

```sh
offckb contract prepare upgrade counter --network testnet --plan upgrade.json
offckb contract review --network testnet --plan upgrade.json
offckb contract sign --network testnet --plan upgrade.json --approve "$APPROVED_DIGEST" --privkey-file "$TESTNET_KEY_FILE" --signed signature.json
offckb contract submit --network testnet --plan upgrade.json --approve "$APPROVED_DIGEST" --signed signature.json
offckb contract status counter --network testnet
```

- `prepare` 不签名、不广播、不占用输入、不更新部署记录。全局 `--json` 的 `plan` 与 `--plan` 新建的文件一致。产物与旧代码相同的升级返回 `unchanged`。已准备的计划包含代码、旧 Cell、交易及输入、实际容量、找零和费用。除 RPC 交易外，金额以十进制 shannon 字符串表示。
- 单次选择一个 ELF 或 `.bc` 文件，最大 500 KiB。旧命令支持[目录过滤](../src/deploy/artifacts.ts)、`--only` 和 `--exclude`。产物路径以运行命令时的项目根目录为基准，保留符合物理文件身份的[相对路径与符号链接](../src/deploy/toml.ts)。改名后传新文件路径和原有 `--id`。
- 旧命令在 Testnet 上按实际密钥[识别内置公开账户](../src/util/fork-safety.ts)并告警，非交互时需 `--yes`。任何人都能花费此类账户的 Cell。Testnet 快捷命令和包含纳管合约的目录部署都拒绝内置密钥。主网按控制锁拒绝内置公开账户。分步发布不能用 `--yes` 跳过摘要核验。
- [系统脚本命令](../src/cmd/system-scripts.ts) 的 `ccc` 和 `lumos` 两种样式默认输出纯 JSON。全局 `--json` 把数据放入 `scripts`。裸 `-o` 维持多网结构，显式网络或 `system` 样式写单网记录，`ccc` 和 `lumos` 写对应格式。

### 迁入旧项目

```sh
offckb contract import counter --network testnet --migration "$RECEIPT" --artifact build/release/counter
offckb contract list --network testnet
offckb contract history counter --network testnet
```

也可以用 `--out-point <tx-hash>:<index>` 代替 migration。导入会核验交易、确认数、区块、代码数据、锁、Type ID 和存活状态。旧记录的 `type_id` 是完整 type script 哈希，链上脚本的 `args` 另行核对。仅凭 TOML 或 Type ID 哈希无法定位本命令所需的输出。

[PR #596 的混合部署评审](https://github.com/ckb-devrel/offckb/pull/596#discussion_r4996824323) 指出普通部署可能遮蔽同名 Type ID。新流程预检整个目录批次的名称和归属，逐项完成准备和必要的签名后才接管相应旧记录。目录部署按已绑定的项目路径更新可用的纳管合约，保留合约 ID 和导出键。升级需显式传入 `--type-id`，同一名称不能切换部署模式。若有纳管产物未绑定或丢失，目录部署会阻止新建 Type ID，避免误把改名当作首发。此时可用 `contract deploy --type-id` 明确新建。新建导出键默认保留 basename 及 `.bc` 后缀。迁入旧记录沿用原键，按 outpoint 迁入则用指定 ID。只刷新回执时保留已有 TOML。迁入时没有绑定产物的项目可在升级时同时指定路径和 `--id`，签名前核对旧版 TOML 中的路径、名称、Type ID 模式和锁。需要改绑时显式传入 `contract import` 的 `--artifact`。历史混用时，先在新输出目录显式迁入选定的 live receipt，后续沿用该目录。

## 3. 插件调用与核验

普通 `offckb ckb-cli` 仍使用 [Devnet 只读网关](../src/plugins/broker.ts)和持久化插件目录。仅[部署适配器](../src/deploy/ckb-cli.ts)可以为指定网络绑定临时只读网关。它在插件租约内核对官方目录来源、版本、权限、执行配置和可执行文件摘要。安装器先验证[固定归档](../tools/ckb-cli.json)，再记录解包后的 SHA-256。旧记录缺少摘要时需要重新安装一次。

[运行器](../src/plugins/run.ts) 保留终端透传。部署调用使用独立临时目录、临时 `CKB_CLI_HOME` 和 `--info-file`，每个子进程限时 60 秒。公开网络的网关允许长连接连续读取，普通插件的只读边界不变。原生工具拥有当前用户的操作系统权限。临时目录和网关无法限制该用户的其他文件与网络访问。

### 固定版本单签实验

初次实验在 macOS arm64 的临时纯 Devnet（CKB 0.208.0）上，使用本地目录安装 `ckb-cli 2.0.0`（`80efc21`），沿用仓库描述文件的参数和权限。用公开测试账户和仓库内的 `always_success`、`sudt` 依次作为同名合约的两版产物。以下宿主步骤由临时测试程序执行。正式预览入口只接受官方目录安装。

1. 用当时的 `offckb deploy --type-id` 首发。通过插件执行 `deploy gen-txs`，传入原 migration 目录和项目 TOML。原样传入时找不到二进制，因为[原生工具的工作目录](../src/plugins/sandbox.ts)是安装目录，[上游按进程工作目录打开文件](https://github.com/nervosnetwork/ckb-cli/blob/v2.0.0/src/subcommands/deploy/mod.rs#L777-L785)。将临时 TOML 的 `location.file` 解析为绝对路径后生成了升级计划。项目记录继续保留相对路径。
2. 用 `--local-only deploy sign-txs --add-signatures` 签名。[上游进入 deploy 时仍加载创世块](https://github.com/nervosnetwork/ckb-cli/blob/v2.0.0/src/main.rs#L167-L171)。拒绝所有 RPC 时签名失败。仅由本地服务回答 `get_block_by_number("0x0")`、其余请求全部拒绝时，本例签名成功。隔离签名应从可信来源预置并核验创世块及输入交易，不能依赖 `--local-only` 阻断网络。
3. [交易文件](https://github.com/nervosnetwork/ckb-cli/blob/v2.0.0/src/subcommands/deploy/intermedium_info.rs#L16-L29) 中 `cell_tx` 保持不变，签名写入 `cell_tx_signatures`。[上游 apply-txs](https://github.com/nervosnetwork/ckb-cli/blob/v2.0.0/src/subcommands/deploy/mod.rs#L513-L542) 会组装并发送。实验中宿主只填充该单签组的 witness 签名字段，执行 `dry_run_transaction` 后直接提交至临时节点。插件只读网关全程未开放写权限。
4. 交易达到 `committed` 后，CCC 查回新 Cell，Type ID 和控制锁不变，`dataHash` 与新产物一致，outpoint 已更新，旧 Cell 已花费。外部提交后项目的 `scripts.json` 仍指向旧 Cell。第 5 节说明受管提交如何避免旧依赖继续被使用。

本次 `gen-txs` 通过[只读网关](../src/plugins/broker.ts)调用了 `get_block_by_number`、`get_blockchain_info`、`get_live_cell`、`get_consensus`、`get_tip_header`、`get_epoch_by_number`、`get_tip_block_number`、`get_indexer_tip`、`get_cells` 和 `get_transaction`。这些方法可作为升级集成测试的观测基线。

**迁入时需转换容量口径。** OffCKB 的 [`occupied_capacity`](../src/deploy/index.ts) 仅计数据，[上游同名字段](https://github.com/nervosnetwork/ckb-cli/blob/v2.0.0/src/subcommands/deploy/state_change.rs#L125-L149) 包含完整 Cell 最低容量。本例中 1,696 字节的新产物按两种口径分别为 1,696 和 1,822 CKB。[准备逻辑](../src/deploy/prepare.ts) 暂存旧记录时已按完整 Cell 重算。[交易核验](../src/deploy/verify-prepared.ts) 从链上输入和交易输出独立计算手续费，并按 1,000 shannons/kB 复核。

## 4. 插件发行

当前随 OffCKB 的 catalog 固定一个版本。下列独立发行和多版本能力是后续设计，尚未交付。

- **产品入口**沿用 `offckb plugin install ckb-cli`、`plugin install ckb-cli@<版本>`、`plugin list`、`plugin which`、`plugin remove`。普通安装从官方插件渠道解析推荐兼容版本，显式版本适合团队复现。官方目录提供发现入口和信任根。
- **制品**由独立发行的适配器与匹配的上游平台二进制组成。发布清单列出插件版本、上游 `ckb-cli` 版本、平台、资产摘要、协议兼容范围和已验证的签名能力。清单通过受信的发行身份签名，安装器校验签名、摘要、有效期和兼容范围。离线安装使用同一签名清单和制品。
- **升级**由用户主动触发，验证通过后原子切换。现有插件存储继续由插件身份管理，测试账户与生产签名环境分开。更新失败保留原安装。每次发布固化协议、插件版本、二进制版本和制品摘要，跨进程继续发布时核对这些身份。团队可以显式安装并审核历史版本，自动解析拒绝过期或回退的元数据。

当前仅支持随 release 固定的 catalog 和本地目录安装（`isToolSource` 只接受本地目录），尚无远程独立分发渠道。独立渠道增加签名元数据和分发解析，继续复用现有注册、平台选择、制品验证和原子切换生命周期。 [OffCKB 二进制插件生命周期](binary-tools.md) · [TUF 更新安全模型](https://theupdateframework.io/docs/security/)

首选以一个受管理的包安装适配器入口和对应的 `ckb-cli`。当前从下载到安装的路径均假设单文件可执行体，需要同步扩展 `tool-install.ts`（显式包内普通文件清单与校验）、`native.ts`（`planPlatformsInstall` / `planLocalInstall` 的单文件 `entry`/`binName` 假设）及 `manifest.ts`。适配器按已验证的包内路径调用 `ckb-cli`，保证运行的二进制与发布记录中的制品一致。 [当前归档提取实现](../src/plugins/tool-install.ts) · [原生安装流程](../src/plugins/native.ts)

## 5. 部署记录、当前版本和恢复

[输出目录](../src/deploy/workspace.ts) 默认是 `./deployment`。按网络和 ID 跟踪合约，同一网络内的 ID 和导出键不可相互占用。写操作使用同一个输出目录锁，覆盖所有合约和网络。ID 和导出键最多 200 个 UTF-16 代码单元，UTF-8 编码上限为 255 字节。写入新记录前在锁内只读检查实际导出目录。空目录不会占用导出键。文件系统不区分大小写时，批次内和待确认的导出键也按同一规则预留。并发写入遇到冲突会报错。切换输出目录会失去原目录中的并发保护与历史。

| 文件 | 用途 |
| --- | --- |
| `deployments.json` | 保存网络身份、合约路径、版本历史、待确认交易及暂时撤下的旧导出。确认时先记录 migration 文件名，再写兼容文件。重试包必须匹配版本交易哈希及审批摘要 |
| `.offckb-recovery/` | 按内容哈希保存历史签名包和外部交易。与部署日志一起备份、限制读写权限，两者均不纳入版本控制 |
| `scripts.json` | 兼容 CCC 和 v4 模板的网络分组，按键合并。普通部署为 `data2`，Type ID 为 `type`，两者都含 `dataHash` |
| `deployments-status.json` | 每个 ID 的最新确认记录、`usable`、原因、代次及 `scripts.json` 的 SHA-256 |
| `<network>/<key>/migrations/*.json`、`deployment.toml` | 核验确认后写入兼容记录。时间戳递增，保留旧版数据容量字段。有产物路径时才生成 TOML |

1. 宿主完成验签和试运行后，先原子替换提交意图，再从 `scripts.json` 撤回这个键，最后更新状态文件。三步成功后才允许广播。待确认升级保留最后确认版本，旧依赖不可用。
2. Devnet 最多轮询约一分钟，Testnet 约两分钟。Mainnet 节点返回预期哈希即返回 `pending`。每笔分别保存，后续合约失败不会撤销其他已确认记录。
3. `contract status [id或交易哈希] --network <network>` 对账整个网络并按需过滤显示。核对交易哈希、主链区块、确认深度、存活状态和输出内容。确认后回填 migration、TOML 和导出。发生重组、Cell 被花费、实例变化时撤下依赖。代次或摘要不一致时本地读取报告 `split_export`，由 `status` 修复。取得输出目录锁后，先撤下未核验的依赖再连接节点。状态文件代次高于日志时，报告 `journal_behind` 并保留较新的交易证据，同代日志内容摘要不符时报告 `journal_diverged`。恢复与 `journalSha256` 匹配的日志和私有文件后再对账，暂存的旧导出在验证并写盘后清理。旧导出也按同一确认深度、主链区块、存活状态及代码身份校验，通过归属检查后才恢复。修复中断时，未完成核验的网络不导出依赖，按 `deployments-status.json` 中的 `unverifiedNetworks` 逐网对账。日常对账也检查日志指定的 migration 与旧版实际选取的最新文件，补回缺失的 migration 和已绑定产物的 TOML。提交前记录 TOML 摘要或文件缺失状态，确认时保留等待期间的外部改动。文件冲突时撤下对应导出，继续检查其他合约，再汇总报告 `export_conflict`。若结构、名称、outpoint、数据哈希或 Type ID 不符，或缺少旧版必读的 `occupied_capacity`，保留原文件并暂停恢复。备份并移出冲突文件或还原正确记录后，重跑 `status`。外部花费和重组需主动刷新。
4. 网络中断或链重组后，先执行 `status`。核实审批摘要后才使用 `contract retry <id> --approve <digest>` 原样重试。已在池中或已上链的交易不会重复发送。若待确认版本依赖前一版本，或两笔已确认的版本一起被回滚，可先用前一版的 ID 和审批摘要原样重试。按交易输入跨 ID 预留子交易及其直接引用的受管父交易输入，后续版本确认前不恢复导出。历史重试独立保留输入，直到自身确认或冲突得到证明。重试父交易会重新核对实际依赖它的历史版本。其他 ID 引用这笔交易的依赖也会暂时撤下，待 `status` 核实确认深度和存活状态后恢复，原有归属不变。原产物路径被占用时，仍可原样重试已审批的回滚交易或父交易，冲突的导出保持不可用。用 `status <交易哈希>` 查询历史交易的确认状态及当前可用版本，同一笔交易产生的多个合约输出按合约和输出索引去重。已确认冲突的版本只保留在历史中，后续回滚不会重新启用它或占用其输入。归档历史交易不会清除独立的待确认交易。若有另一笔达到确认要求的主链交易花费了原输入，用 `contract recover <id> --approve <digest> --conflicting-tx <hash>` 核实并归档冲突，重新核验前一版本。仅凭超时、查不到交易或输入不可用不能解除待确认状态。若待确认或已回滚的交易依赖已失效的受管父交易，额外传入 `--ancestor-approve <父交易审批摘要>`，同时核验父子审批、输入关系、两笔交易均不在主链和交易池中，以及花费父交易输入的确认凭据。该操作只解除直接子交易，父交易另行核验和恢复。不同 ID 的父子交易可按任意顺序核实冲突，支持尚未写入确认历史的受管父交易。
5. 已确认但随后被花费的代码 Cell 进入历史，撤回对应依赖。普通部署可以沿用原 ID 重新部署。Type ID 在外部升级后，可向原 ID 迁入经核验的同一 Type ID 和控制锁的存活输出。
6. 对已迁入的外部 Type ID 升级，若链重组使前一版重新存活，可用 `contract recover` 指定失效版本交易哈希作为 `--approve`，并提供经过确认的冲突交易。核验原交易输入、冲突花费、前一版本控制锁、Type ID 和归属后才能恢复。如果另一笔已确认升级花费了前一版本，先核对其存活输出的 Type ID 和控制锁，再归档失效版本。前一版本保持不可用，需明确迁入替代输出。已回滚版本的 migration 和 TOML 归档到 `orphaned/<tx-hash>/`。同一交易反复回滚时，日志在移动文件前固定带序号的新目录，中断后继续使用同一目录。普通合约可以先显式迁入已花费的确认凭据，以不可用状态留档，再分步准备替代交易。
7. `list` 与 `history` 只读本地记录。Devnet 重置后使用新输出目录。新版 v4 模板可为部署和测试设置同一个 `OFFCKB_DEPLOYMENT_DIR`。旧记录用于审计，不能直接沿用其依赖。

## 6. Mainnet 发布校验

- [网络身份](../src/deploy/chain.ts) 取自本机配置，计划和插件不能提供 RPC。公链要求可信 HTTPS 端点，核对创世哈希、链名、共识、同步与索引器。纯 Devnet 要求 HTTP 回环、无 fork 标记、本地 `list-hashes` 与活体创世哈希一致、Dummy 共识和首块哈希一致。
- [交易核验](../src/deploy/verify-prepared.ts) 限定一个标准单签组，校验交易序列化、零占位 witness、旧代码输入、出资输入、锁、Type ID、网络依赖、输出数据、最低容量、找零及实际费用。脚本升级保持旧控制锁。
- [审批摘要](../src/deploy/identity.ts) 覆盖排序后的完整计划及未签名 witness。CKB 交易哈希本身不含 witness。审阅者应对照预期构建的 `dataHash`，核对所有输入输出及费用，并通过可信渠道传递摘要。摘要本身不能证明组织审批人身份。
- [签名交接](../src/deploy/sign.ts) 要求 `--approve` 精确匹配，签名前再次从实际交易和 live Cell 重建计划。专用签名机用访问受限的密钥文件，内容为 64 个十六进制字符，不带 `0x`。签名命令只将文件路径交给插件。签名机需要可信 RPC。提交前再次验证计划与分离签名，按 sighash_all 规则核验签名对应的控制锁，宿主只填入指定签名槽，直接执行 `dry_run_transaction` 和 `send_transaction`。交易 JSON 上限为 2 MiB。只读网关不接收写请求。

## 7. 实施与验收

| 范围 | 已有证据 | 尚需验收 |
| --- | --- | --- |
| 产物、插件与单签 | [单测](../tests/contract-prepare.test.ts) 和 [隔离链集成脚本](../scripts/contract-prepare-smoke.mjs) 覆盖普通与 Type ID 部署、升级、无变化、含空格路径、ELF 和 v4 双合约 `.bc`，含 450 KiB 产物 | 更多平台和节点版本 |
| 迁入与恢复 | 用本地 v0.5.1 标签构建旧 CLI，实测旧版部署、新版按 migration 迁入和升级、CCC 读取。另测按 outpoint 迁入。真实 Devnet 提交时强制退出，再由 `status` 回填。另有[签名篡改、批次冲突、并发、确认回退和重试测试](../tests/contract-release.test.ts) | 保留真实历史项目样本做发行回归 |
| Pudge Testnet | 官方工具、公开地址、实际节点只读准备及审阅 | [#597](https://github.com/ckb-devrel/offckb/issues/597) 的专用测试账户双 Rust 合约首发、单合约升级和 CCC 联调写链验收 |
| Mainnet | 真实创世系统合约只读导入和对账。签名、错误网络、提交与 24 次确认使用模拟 RPC | 在授权环境完成 Testnet 演练与独立审阅后再安排真实主网验收 |

隔离集成脚本使用本机提供的 CKB 和官方 ckb-cli 归档，在临时目录启动节点和矿工。此工作树已在 macOS arm64、CKB 0.208.0 和 ckb-cli 2.0.0 上运行。

```sh
pnpm build
node scripts/contract-prepare-smoke.mjs <ckb-executable> <ckb-cli-release-archive> [v0.5.1-build/index.js]
```
