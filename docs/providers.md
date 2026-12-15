# 多供应商模型管理

路由服务运行后，执行 `dscodex ui` 或 `node src/cli.mjs ui`。macOS 也可双击项目中的「模型管理.command」。命令会签发一个有效期为 8 小时的本地管理链接，并用默认浏览器打开。重新运行会让之前的管理链接失效。无图形环境可用 `dscodex ui --print`，请勿分享输出。

## DeepSeek 官方账号

安装可选的 DSH 账号组件时，在本仓库运行 `npm ci --prefix adapters/dsh --ignore-scripts`。已安装时无需重复操作。在 DeepSeek Harness 登录账号，然后打开「DeepSeek 官方」，选择「本地 DSH 账号」或「官方 API Key」。验证和保存只会向官方查询模型目录，保存后下一次请求生效。余额不足时可能报 HTTP 402，路由不会自动改投其他供应商。

DSH 采用本地只读适配器，按请求使用当前 DSH 登录状态。账号由 DSH 管理，凭据不会写入 DSCodex。适配器仅为官方模型列表和推理地址申请授权。登录状态和 API Key 不会互相回退。手动填写的 API Key 沿用原来的本地密钥存储。

如果原本用 `gateway set` 把第三方线路绑定在默认入口，请先在无活跃会话时运行 `dscodex stop`，再执行 `dscodex gateway migrate 备用线路`。此操作把网关迁移为可编辑的自定义供应商。随后运行 `dscodex official dsh` 或 `dscodex official key`，按原启动方式重启路由。官方模型使用 `deepseek/official-flash`。旧会话的 `deepseek/deepseek-flash` 仍对应原第三方线路，即使删除这条线路也不会改投官方。请用 `dscodex providers` 查询当前 ID。

## 添加模型

1. 在「添加供应商」里填入名称、接口协议、基础地址和 API Key。填写到 API 版本路径，例如 `https://example.org/v1`。本地服务也支持 `http://127.0.0.1:端口/v1`。代理可留空直连，或单独填写 HTTP / HTTPS 代理地址。
2. 点「获取模型」。路由请求该供应商的 `/models`，一次最多导入 2000 项。新发现的模型默认关闭，不覆盖之前的选择。供应商没有模型目录时，点「手动添加」，使用该服务实际接受的模型 ID。
3. 选中要用的模型，展开「设置」调整显示名称、上下文窗口、最大输出、图片输入和默认推理强度。默认使用文本输入，推理强度由上游决定。请按模型能力设置，避免对不支持的模型发送额外参数。
4. 点「测试此模型」可发送一次简短的推理请求，供应商可能计费。点击「保存配置」后，无需重启路由。菜单会在 Codex 下次拉取模型目录时更新。若桌面端仍使用旧缓存，保存工作后完整退出、重新打开并新建对话。
5. 在 Codex 选择「模型名 · 供应商」。已加载到菜单的模型可逐轮切换。终端用 `dscodex providers` 查看启用的模型 ID，再用 `codex -m 'dsc/供应商标识/模型ID'` 选择。重命名显示名会保留路由标识。删除供应商、停用模型后旧标识会返回错误，不转给 GPT。

## 协议与限制

| 协议 | 实际请求路径 | 工具和推理参数 |
| --- | --- | --- |
| OpenAI Responses | `/responses` | 函数工具转换，按需发送 `reasoning.effort` |
| OpenAI Chat Completions | `/chat/completions` | 转换消息与工具，按需发送 `reasoning_effort` |
| Anthropic Messages | `/messages` | 转换消息与工具，按需发送 `output_config.effort` |

支持文本、图片、流式回复、客户端函数调用、原生补丁和工具搜索。工具参数收齐后再交给 Codex。能否使用视觉、电脑操作或复杂工具取决于模型、供应商和客户端。不会模拟供应商的托管搜索、服务端执行工具或其他专有能力。模型间切换会传递现有对话上下文、相关附件和工具结果。不同供应商的私有推理状态不保证能互通。敏感内容建议新开对话。

## 配置和故障隔离

- 现有 GPT 订阅与 DeepSeek Flash 的入口继续沿用原来的设置。旧版单网关迁移后在管理页编辑。新增供应商另存于 `$CODEX_HOME/dscodex/providers.json`，默认路径为 `~/.codex/dscodex/providers.json`。Unix 文件权限为 0600，Windows 使用 DPAPI 存储密钥。更改基础地址必须重新填写密钥。
- 管理 API 只接受本地授权请求。管理页不回显已保存的密钥。模型请求不继承 Codex 的登录和会话头，不跟随重定向，不自动换供应商。已有 GPT 请求仍经过本地路由，服务停止会影响 GPT。
- 配置文件损坏时停用自定义模型并提示修复，原有连接仍可用。`dscodex uninstall` 会删除本工具保存的供应商和密钥。仅停用某条线路时请使用管理页开关。
