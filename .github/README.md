# PingMoon Connect

在 **DeepSeek Harness** 的主会话里使用自己的 **ChatGPT 套餐**。通过浏览器授权后，就能在原有模型菜单选择账号可用的模型。会话、文件工具和操作审批仍由 DSH 管理。

**[下载 macOS 安装包](https://github.com/PingMoon/dsh-chatgpt/releases/download/v0.2.2/dsh-chatgpt-0.2.2-mac.zip)**　·　[版本与校验值](https://github.com/PingMoon/dsh-chatgpt/releases/latest)　·　[数据说明](../PRIVACY.md)　·　[反馈问题](https://github.com/PingMoon/dsh-chatgpt/issues)

![设置 → 模型中的 ChatGPT 账号卡片，使用模拟账号演示](../docs/account.png)

*模拟账号演示。模型列表和推理档位以你的账号实际返回为准。*

## 开始使用

适用于 **macOS**，已验证的宿主版本为 **DeepSeek Harness 0.3.0-rc.2**。需要可使用 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) 套餐授权的个人账号。无需配置 API Key、Codex CLI、DS Bot 或本地转发服务。

1. 把 DeepSeek Harness 放在「应用程序」里，至少打开一次。保存工作并按 **⌘Q** 完全退出。
2. 下载上方的 **macOS 安装包** 并完整解压。双击 **安装或更新.command**。安装器会检验插件包，并调用 DSH 自带的包管理器安装依赖。首次安装需要联网。
3. 重新打开 DSH，进入 **设置 → 模型**，滑到底部，在 [ChatGPT 卡片](../docs/sign-in.png) 点击 **Continue with ChatGPT**。
4. 首次授权时核对 **PingMoon Connect**、账号、工作区和套餐权限。返回 DSH，看到可用模型后，在新会话的模型菜单中选择 **ChatGPT** 下的模型。

安装包没有 Apple 签名或公证。若系统拦截脚本，可先[检查脚本内容](../安装或更新.command)并核对版本页的 SHA-256。也可自行从源码打包。请勿关闭系统安全保护。

## 使用边界

- 支持流式文本、推理档位、本地工具和多轮工具结果。当前只支持本人在本机发起的主会话，暂不支持图片、附件、定时任务或子 Agent。
- 使用时会向 OpenAI 发送会话上下文、工具定义和结果，可能包含文件内容。请求消耗所选账号的套餐或点数。可通过「管理用量」打开 [ChatGPT 用量设置](https://chatgpt.com/settings/usage)。
- 凭据加密存储在本机，密钥由 macOS 钥匙串保存。插件与宿主共享进程，请仅安装信任的插件。详见[数据说明](../PRIVACY.md)。

## 管理账号

**还在等浏览器？** 回到卡片点击「取消登录」，再重新开始。已在浏览器同意的授权可以在 ChatGPT 安全设置中检查。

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
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add --ignore-scripts "$PWD/dist/dsh-chatgpt-0.2.2.tgz"
```

插件通过 `ctx.llm.registerAdapter` 注册提供商，在 `settings.models.footer` 复用 DSH 账号组件。登录、令牌续期和本机加密见 [auth.mjs](../src/auth.mjs) 与 [store.mjs](../src/store.mjs)。模型请求和工具转换见 [provider.mjs](../src/provider.mjs) 与 [adapter.mjs](../src/adapter.mjs)。

独立社区项目，与 OpenAI、DeepSeek 无官方隶属关系。源码使用 [MIT 许可证](../LICENSE)。使用服务时请遵守 [Sign in with ChatGPT 条款](https://openai.com/policies/sign-in-with-chatgpt-terms/)。安全问题请[私密报告](https://github.com/PingMoon/dsh-chatgpt/security/advisories/new)。
