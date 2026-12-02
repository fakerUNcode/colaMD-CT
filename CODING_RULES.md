# ColaMD CT 全局编程准则（零回归铁律）

本文件为仓库根目录全局硬性开发准则，适用于本项目内所有维护者、贡献者及 AI Agent。任何代码改动、Bug 修复、性能优化或发版都必须无条件遵守。

## 一、零回归铁律（最高优先级）

> **任何 Bug 修复与功能改动，必须同时保证：所有基础功能正常可用，且历史上已经修复过的 Bug 不得复发。**

不允许为了修好一个症状而破坏另一个功能，不允许用临时补丁掩盖结构性缺陷，不允许通过删减或放宽已有有效测试断言来换取通过。

## 二、改动前必做（影响面审计）

1. **先查根因，不拍脑袋打补丁**：修改前先阅读相关模块与最近关联提交，确认问题是一处局部缺陷还是跨场景共性问题。
2. **全场景覆盖检查**：凡涉及 Markdown 解析、渲染、原文本预览、编辑、快捷键、菜单或主题的改动，必须同步核查全部受影响载体：
   - 正文段落、引用块（单行/多行/嵌套 `>`）、有序与无序列表、任务列表、标题（1–6 级）
   - 嵌套行内格式（`**`、`*`、`***`、`__`、`_`、`~~`、`==`、上下标、行内代码、行内公式、链接、图片、HTML 标签、转义、脚注）
   - 表格（渲染态、单元格显形就地编辑态、表格源码态、表头拖拽、行列操作）
   - 大纲渲染、搜索高亮、复制、导出（PDF / HTML / Word / 图片）与源码模式切换
   - 多平台（macOS / Windows / Linux）交互一致性
3. **规范先行**：改动与 [design.md](design.md) 冲突时，先更新规范并说明理由，再改代码。

## 三、改动时必做（架构底线与测试锁死）

1. **源码是唯一真相**：遵守 [docs/editor-architecture.md](docs/editor-architecture.md)，装饰层绝对不许修改 `state.doc`，确保 `save(open(x)) === x`。
2. **统一算法，拒绝双轨拼补**：同一类解析或交互逻辑（例如正文与表格的行内格式、多平台的菜单与命令入口）应尽量统一核心规则，禁止叠加脆弱的二次修补去对抗底层错误状态。
3. **每个修复必须入回归网**：修复任何用户反馈的 Bug 后，必须在对应的 `scripts/verify-*.mjs` 脚本中追加最小复现断言，把该场景永久锁进自动化回归网，防止后续改动令其复发。
4. **保持既有断言完整**：除非原断言本身记录的是被明确修正的错误行为（需在提交说明中写清理由），否则严禁删除、跳过或弱化任何既有回归用例。

## 四、提交与发版前门禁（全量验证，缺一不可）

在 `git commit`、`git push` 或打 tag 发版之前，必须全部通过以下检查（且命令判断成败必须使用 `set -euo pipefail`，禁止管道吞掉退出码）：

1. **代码与类型检查**：
   - `git diff --check` 无空白/格式异常
   - `npx tsc -p tsconfig.main.json --noEmit`
   - `npx tsc -p tsconfig.preload.json --noEmit`
   - `npx tsc -p tsconfig.renderer.json --noEmit`
   - `npx tsc -p tsconfig.web.json --noEmit`
2. **全新构建**：执行 `npm run build`，保证验收脚本验证的是最新产物。
3. **串行全套真机验收**（严禁并行运行 Electron 验收脚本，必须逐条串行执行）：
   - `npm run verify:markdown`（字节保真）
   - `npm run verify:syntax`（全语法渲染）
   - `npm run verify:reveal-search`（光标披露与查找高亮）
   - `npm run verify:table-cells`（表格单元格渲染与就地编辑）
   - `npm run verify:table-ops`（表格操作、快捷栏与公式交互）
   - `npm run verify:v2731`（图片默认缩放、大纲公式与表格显形）
   - `npm run verify:commands`（格式命令与菜单/快捷键入口）
   - `npm run verify:keybindings`（快捷键改绑与同步）
   - `npm run verify:menu-parity`（菜单齐全度与查找/剪贴板）
   - `npm run verify:scroll-render`（长文滚动惰性解析渲染）
   - `npm run verify:source-mode`（渲染/源码双向切换）
   - `npm run verify:outline`（大纲定位跟随）
   - `npm run verify:math-click`（公式点击落位）
   - `npm run verify:list`（列表编辑手感）
   - `npm run check:theme-colors`（主题变量契约）
   - 涉及图片/更新/导出改动时，补跑 `verify:image-menu`、`verify:image-render`、`verify:image-controls`、`verify:startup-updates`、`verify:mac-updater`、`verify:image-export`
4. **本地打包验证**：按 [docs/packaging.md](docs/packaging.md) 完成当前平台单架构 `--dir` 打包核验。
5. **远端 Release 核对**：推送分支合并至 `main` 并打 tag 触发 CI 后，必须等待三平台构建与 Release 发布全部成功，并核对全部资产齐全。
