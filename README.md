# 无间记忆 · dsh-memory-wujian

DeepSeek Harness（DSH）的长期记忆插件，跨会话保存偏好、协作约定和项目事实。

## 在 Desktop 中安装

1. 克隆 `https://github.com/zhenchaozhu/dsh-memory-wujian.git` 到固定目录。在该目录用 Node 24 或更高版本运行 `npm install` 和 `npm run build`。
2. 打开 Desktop 的 **插件 → 添加插件**，选择含有 `package.json` 和 `cordis.patch.yml` 的本地目录。保留此目录。不要在同一 Profile 重复安装旧版记忆插件。
3. 确认插件已启用，按提示重启。新建会话，请助手用 `memory` 工具保存一条测试偏好，再开一个会话查询并忘记它。

此包提供 Host 插件。Vue 设置页需要客户端挂载自定义元素并转发请求，安装 Host 插件不会自动在官方 Desktop 增加设置页或会话开关。已有客户端仍可显式传入 `config.home`。

## 数据与隐私

默认保存在当前 Profile 的 `DSH_PROFILE_DIR/dsh-memory-wujian/memory/`，同一 Profile 内共享账号级记忆，项目记忆按工作区区分。不同用户请使用独立 Profile。记忆文件以明文存储，不要保存密钥。启用记忆时，核心偏好、记忆索引及按需读取的正文可能发送给对话模型；自动提取和整理会向配置的模型发送对话片段或记忆内容，可能产生费用。卸载插件前如需清除本地数据，请先停用插件、退出 Host，并确认备份及目录范围。

## 工作方式

- **带入**：开启记忆的会话，系统提示里带核心偏好和一份记忆索引。索引每个领域一行，只写领域名、条数和主题名，不写内容。模型按需用记忆工具 `read` 读整个领域或其中一个主题，用 `search` 查找路径。
- **写入**：模型用记忆工具保存、更新、忘记；会话空闲后自动提取值得记住的内容。冲突的内容进“待确认”。
- **存储**：启用中记忆的正文存在账号目录下的领域 Markdown 文件里（`memory/account/`、`memory/workspaces/<工作区路径哈希>/`，未归入的在 `_inbox.md`）。SQLite 只存调度数据，以及停用、待确认、已归档条目。
- **整理**：后台按顺序做精确去重、过期归档、到期删除、淘汰、相似合并、定期重排、归入领域与主题。启用中的记忆最多 256 条（核心偏好不计入），30 天没读过的归档，归档的条目可以在设置页恢复。

## 开发

需要 Node 24（使用内置 `node:sqlite`）。

```bash
npm install
npm test          # node --test
npm run build     # 构建设置页到 ui/dist/
```

`npm pack` 会在打包前构建设置页，生成包含 Host 模块、安装清单和前端资源的压缩包。迁移测试使用仓库内的历史版本夹具，无需原始 Git 历史。

## 目录

| 路径 | 内容 |
|---|---|
| `index.mjs` | 插件入口 |
| `store/` | SQLite、领域文件、索引、搜索 |
| `tool/` | 记忆工具（save / update / forget / search / read） |
| `extraction/` | 自动提取 |
| `consolidation/` | 记忆整理 |
| `auxiliary/` | 辅助模型调用与用量控制 |
| `api/` | 设置页与 Host 调用的内部接口 |
| `ui/` | 长期记忆设置页（Vue） |
| `vendor/` | 系统提示段落：核心偏好、记忆用法和记忆索引 |

## 文档

- 术语：`GLOSSARY.md`
- 架构决策：`docs/adr/`
- 规格：`docs/specs/memory-v2/`（整体）、`docs/specs/memory-index/`（记忆索引与按需读取，当前设计）
- 凭据过滤：`docs/credential-guard.md`
