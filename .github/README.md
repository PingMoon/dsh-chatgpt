# PingMoon Connect

在 **DeepSeek Harness** 中使用自己的 **ChatGPT 套餐**。通过浏览器授权后，就能在原有模型菜单选择账号可用的模型。会话、文件工具和操作审批仍由 DSH 管理。

**[下载 macOS 安装包](https://github.com/PingMoon/dsh-chatgpt/releases/download/v0.3.9/dsh-chatgpt-0.3.9-mac.zip)**　·　[版本与校验值](https://github.com/PingMoon/dsh-chatgpt/releases/latest)　·　[数据说明](../PRIVACY.md)　·　[反馈问题](https://github.com/PingMoon/dsh-chatgpt/issues)

![设置 → 模型中的 ChatGPT 账号卡片，使用模拟账号演示](../docs/account.png)

*模拟账号演示。推理菜单仅列出账号提供且当前接口支持的固定档位。*

## 开始使用

适用于 **macOS**，已验证的宿主版本为 **DeepSeek Harness 0.3.0-rc.2**。需要可使用 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) 套餐授权的个人账号。无需配置 API Key、Codex CLI、DS Bot 或本地转发服务。

1. 把 DeepSeek Harness 放在「应用程序」里，至少打开一次。保存工作并按 **⌘Q** 完全退出。
2. 下载上方的 **macOS 安装包** 并完整解压。双击 **安装或更新.command**。安装器会检验插件包，并调用 DSH 自带的包管理器安装依赖。首次安装需要联网。
3. 重新打开 DSH，进入 **设置 → 模型**，滑到底部，在 [ChatGPT 卡片](../docs/sign-in.png) 点击 **Continue with ChatGPT**。
4. 首次授权时核对 **PingMoon Connect**、账号、工作区和套餐权限。返回 DSH，看到可用模型后，在新会话的模型菜单中选择 **ChatGPT** 下的模型。

安装包没有 Apple 签名或公证。若系统拦截脚本，可先[检查脚本内容](../安装或更新.command)并核对版本页的 SHA-256。也可自行从源码打包。请勿关闭系统安全保护。

## 能做什么

- 在 DSH 中对话、选择推理档位、调用工具。支持普通工具模式和 PTC 代码模式。支持图片的模型可以看对话附件和工具返回的图片，其他文件通过 DSH 提供的文件引用交给工具读取。
- 本人发起的任务可以使用自动审核、标题生成、上下文压缩、时间线报告、子 Agent 和团队协作。更新后可以继续使用原有的审批设置。子 Agent 可选的模型由 DSH 的子智能体设置决定，可能少于账号卡片中的模型。
- 工具由 DSH 提供。实际可用范围取决于当前模式、插件、账号和系统授权。遇到需要确认的操作，请在 DSH 里核对内容后决定是否批准。

**独立后台任务默认关闭。** 在 **设置 → 模型 → ChatGPT** 点击「允许后台任务」并确认后，本次登录可用于本机 DSH 的定时任务、目标续作、后台作业唤醒和中断恢复。只在本人专用且任务来源可信的配置中开启。关闭后停止接受新的后台请求，已启动的作业需在 DSH 中另行停止。退出或换号后需要重新允许。

## 用量与隐私

- GPT-6.3 Astra 在同一登录和本机工作目录下，可以复用相同指令和工具的输入缓存。每个主会话独立发送自己的历史。首次请求、配置变化或缓存过期时，命中量可能为零。
- 用同一模型压缩上下文时，插件会尽量沿用本会话的缓存分组。摘要的推理档位和内容仍由 DSH 决定。重要编号和数据请保留原件，压缩后可让模型回查。
- 自动审核、生成摘要和子 Agent 都可能产生额外模型请求。关闭独立后台任务不会关闭当前对话所需的这些调用。
- 使用时会向 OpenAI 发送会话上下文、图片、工具定义和结果，可能包含文件内容。请求消耗所选账号的套餐或点数。可通过「管理用量」打开 [ChatGPT 用量设置](https://chatgpt.com/settings/usage)。
- 凭据加密存储在本机，密钥由 macOS 钥匙串保存。插件与宿主共享进程，请仅安装信任的插件。详见[数据说明](../PRIVACY.md)。

## 管理账号

**还在等浏览器？** 回到卡片点击「取消登录」，再重新开始。已在浏览器同意的授权可以在 ChatGPT 安全设置中检查。

**旧会话选过 persistent 或 ultra？** 在输入框下方点模型名 → 推理等级，重选一个可用档位后再发送。DSH 会保留旧会话的选择和历史报错。升级不会自动替你重发消息或更改档位。

GPT-6.3 Astra 的[固定推理等级](https://developers.openai.com/api/docs/models/gpt-6.3-astra)为 low、medium、high、xhigh、max。账号目录还可能列出其他模式。实测套餐接口拒绝将 persistent 和 ultra 作为固定等级，单独启用[持续推理](https://developers.openai.com/api/docs/guides/persistent-reasoning)所需的 clock 工具也被拒绝。插件不提供这两项。

**旧会话还显示上次的报错？** 更新后完全退出并重新打开 DSH。历史错误会保留，请发送一条新消息验证。切换账号时请另开会话。

**列表为空？** 确认已允许使用套餐，再点「刷新模型」。遇到授权失效请重新登录。

**要换账号？** 换号会先退出当前账号。取消新登录后，旧登录不会恢复。请新建会话，以免把历史内容发送给新账号。

**要卸载？** 先点「退出登录」，再从 DSH 插件页卸载。插件会清理本机令牌并尝试撤销本次登录。若显示撤销未确认，或要彻底解绑，在 [ChatGPT 安全设置](https://chatgpt.com/settings/security) 的「使用 ChatGPT 登录」中检查并断开对应应用。退出后可以重选默认模型，有历史记录时也可以确认恢复原默认模型。

## 从源码验证

使用 Node.js 24 和 npm。在仓库根目录运行以下命令。测试使用模拟凭据和模型，需允许本机回环连接。

```sh
npm ci --ignore-scripts
npm test
mkdir -p dist
npm pack --ignore-scripts --pack-destination dist
```

自行构建时，在已初始化的 Mac 上退出 DSH，然后在仓库根目录运行下方命令。请保留本地 tgz，DSH 会记录这个路径。发布版的双击安装器只接受匹配其内置校验值的包。

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add --ignore-scripts "$PWD/dist/dsh-chatgpt-0.3.9.tgz"
```

插件通过 `ctx.llm.registerAdapter` 注册提供商，在 `settings.models.footer` 复用 DSH 账号组件。登录、令牌续期和本机加密见 [auth.mjs](../src/auth.mjs) 与 [store.mjs](../src/store.mjs)。请求来源校验见 [turns.mjs](../src/turns.mjs)，模型请求和工具转换见 [provider.mjs](../src/provider.mjs) 与 [adapter.mjs](../src/adapter.mjs)。

独立社区项目，与 OpenAI、DeepSeek 无官方隶属关系。源码使用 [MIT 许可证](../LICENSE)。使用服务时请遵守 [Sign in with ChatGPT 条款](https://openai.com/policies/sign-in-with-chatgpt-terms/)。安全问题请[私密报告](https://github.com/PingMoon/dsh-chatgpt/security/advisories/new)。
