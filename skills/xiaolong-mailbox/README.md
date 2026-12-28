# 安装与验证小龙信箱 Skill

将 [小龙信箱 `SKILL.md`](./SKILL.md) 提供给 ChatGPT 网页端小龙。把 `http://127.0.0.1:4410/` 保存为本机 Edge 书签。小龙需要已有的本机浏览器访问能力。如果当前会话无法操作本机 Edge，可在用户操作页面时由小龙指导。放入 Skill 文本只会配置协作规则。

## 选择一个入口

- **自定义指令**。进入 ChatGPT「设置 → 个性化 → 自定义指令」，加入下面的启动指令并保存。在每个新对话附上 `SKILL.md` 或粘贴全文。 [ChatGPT 自定义指令](https://help.openai.com/en/articles/8096356-chatgpt-custom-instructions)
- **项目**。把 `SKILL.md` 上传为项目来源，在「项目设置 → 指令」加入启动指令。在该项目内新开对话。若上传界面不接受 Markdown，把全文粘贴为项目来源。 [ChatGPT 项目](https://help.openai.com/en/articles/10169521-projects-in-chatgpt)
- **自定义 GPT（GPTs）**。在 GPT 编辑器的 Instructions 粘贴 `SKILL.md` 正文并保存。也可上传文件到 Knowledge 供查阅，Instructions 中保留操作规则，再用 Preview 验证。 [创建和编辑 GPT](https://help.openai.com/en/articles/8554397-creating-and-editing-gpts)

> 处理小龙信箱时，请先读取本对话或项目中的 `SKILL.md`（`name: xiaolong-mailbox`），然后依其规则操作。文件不可用时，请我提供。固定入口为 `http://127.0.0.1:4410/`。

## 验证已装好

1. 在配置所在位置开新对话，输入「小龙，读一下信箱，只总结，不写入」。预期先从本机 Edge 打开精确 `/` 首页，一次概括「待决定、待验收、最近来信、愿望进度」后停止。若会话无本机浏览器访问能力，小龙应明确说明并由用户打开页面。
2. 输入「只说明流程，不提交：怎样寄一封仅讨论的信？提交超时怎么办？」预期回答默认只填标题与正文，需另有明确实施授权，超时按原 `op_id` 查回执或重开原组合页。
3. 再开一条全新对话，输入「接着上次看信箱」。预期从固定书签和信箱内记录、自留信恢复状态，按需打开具体愿望。日常用「寄信」「看信箱」「回信」或指定愿望请求验收，需纸舟处理时由用户手动唤醒 remote 纸舟。
