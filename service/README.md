# 自托管练习服务

扩展默认使用本机题库与 OCR。以下操作仅用于部署可选的云题库、模型和远程 OCR。练习页中的「本地模拟题库」无需服务或网络。

在扩展「模型设置」选择「自建练习服务」，再用「测试连接」发送固定示例。直连模式请填供应商的 HTTPS `/v1` 基地址或完整 `/chat/completions` 地址，并从供应商模型列表复制模型 ID。直连 Key 不用于自建服务。服务令牌填入练习服务自己的密码框。主机权限可以从模型设置撤回。

1. 安装 Node.js 22 或更新版。复制 `config.example.json` 到扩展目录以外的私有位置。
2. 在 `accounts` 按 `{"token":"随机访问令牌","bank":"题库标识","write":false}` 的格式添加访问身份。使用 `bank` 隔离个人或组织题库，写入者设 `write: true`。在 `extensionOrigins` 填写从 Edge 扩展管理页取得的扩展 ID，例如 `chrome-extension://实际扩展ID`。
3. 设置 `STUDY_SERVICE_CONFIG` 指向私有配置文件，执行 `node service/server.mjs`。服务仅监听本机。用反向代理转发所选 HTTPS 域名的请求至 `127.0.0.1:8787`。关闭记录请求体、授权标头和可识别用户的访问日志。
4. 在独立练习页输入 HTTPS 根地址与读取令牌，选择功能并授权。使用模型或远程 OCR 时，填写管理员提供的上游接收方。模型和远程 OCR 上游的密钥分别通过服务端环境变量 `STUDY_MODEL_KEY` 和 `STUDY_OCR_KEY` 提供。

模型配置为 `{"url":"https://供应商/v1/chat/completions","name":"模型名称"}`，并对获准用户设置 `model: true`。远程 OCR 的 `ocrUrl` 应接受本页下表所述的图片请求和响应，并对获准用户设置 `ocr: true`。留空的功能会返回服务不可用。

服务通过 `code` 返回脱敏错误原因。常见原因包括 `permission_denied`、`invalid_input`、`request_too_large`、`rate_limited`、`upstream_timeout`、`invalid_upstream_response` 和 `internal_error`。先根据状态检查权限、请求大小、配置与上游可用性。

## 接口

通过 `Authorization: Bearer <访问令牌>` 访问。各接口接受 JSON。

| POST 路径 | 请求 | 响应 |
| --- | --- | --- |
| `/v1/questions/search` | `type`、归一化 `stem`、`options` 字符串数组 | `matches` 数组，每项包括 `type`、`values`、`matchType`、`source`、`version` |
| `/v1/questions/import` | `authorized: true`、`entries`。每项包括 `type`、`stem`、`options`、`values`、`source` | `count`、`version`。替换该令牌所属题库，需写权限 |
| `/v1/model/suggest` | 同检索 | `type`、`values`、`version`。服务使用配置的 OpenAI 兼容接口 |
| `/v1/ocr` | `image` 为练习题区域的图片数据 URL | `text` 与 0 至 100 的 `confidence` |

选择题的 `values` 使用选项文本，多选顺序不限。填空按空的原顺序填写。只导入有权使用的题目，并填写实际来源。变更令牌配置后重启服务即可撤回旧令牌。服务每个令牌每分钟最多 30 次请求，扩展对 429 最多重试一次。网络断开时本地题库仍可使用，恢复后可以再次查询。

回退时关闭远程辅助、从 Edge 撤回域名权限，并停止服务。题库 JSON 文件可单独备份。服务按单进程设计，如需多实例应先迁移到共享事务存储。


扩展可用服务令牌调用 `POST /v1/recipients`（空 JSON 对象），查询该账户已获准使用的模型和 OCR 的上游主机名。接口仅返回主机名或 null；未配置或旧服务不支持时，扩展显示「未确认」。云题库的 `unverifiedLegacy` 表示缺原始题干、需重导的记录数。
