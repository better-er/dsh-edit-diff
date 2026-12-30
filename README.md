# DSH·质量 diff

接管 DSH 浏览器的 `edit` / `write` / `apply_patch` 工具卡片，完整展现模型提交给工具的内容：默认取出 `old_string` 与 `new_string` 的全部行逐行显示，变化行用红绿与行内高亮标出，不再像内置 DiffBlock 那样拿整文件 diff 把未变化的相同行在红绿两区各渲染一遍。`apply_patch` 按补丁里的 hunk 展现每个文件的意图，多文件逐个显示。

渲染全在浏览器端，主机端半身只负责把配置转成 settings 命名空间。单击即换新渲染，不碰 DSH 源码。

## 引言

原版 diff 的显示相当离谱：一次只修改一行，它却把这行连同上下各三行一起带进 diff，共十四行，其中七行被折叠，正好红区和绿区完全不重叠。不点开二级展开根本看不出到底改了什么——点开了也照样看花眼。

这个插件把无关的相同行全部去除。只修改一行时，就只显示一行红一行绿，真正的修改加粗划线，一眼就能看清改在哪里。

另外，PTC 模式下默认只显示调用成功与否，本插件也做了适配，能正常显示修改内容。

## 与另外三件的关系

它是这四件里的头一件。写入这件事第一次看得清之后，才显出另外三处漏：覆写不可逆、内容不合法、远程够不着。对应的分别是 [dsh-write-create-only](https://github.com/better-er/dsh-write-create-only)、[dsh-write-rule-guard](https://github.com/better-er/dsh-write-rule-guard) 与 [dsh-remote-file-system](https://github.com/better-er/dsh-remote-file-system)，四件的首次提交时间也与这层先后一致。

本插件默认已接管最后那件的 `edit_remote`、`write_remote` 与 `apply_patch_remote`，见下面的 `extraTools`。

## 功能

- **完整展现工具意图**：默认按 `old_string` 与 `new_string` 的全部内容逐行呈现，未变化的行也显示，变化行红绿高亮与行内下划线；`apply_patch` 则按每个 hunk 的上下文与改动行呈现。设置里关掉 `showFullSnippet` 就只显示真实差异行。
- **仅差异行**：关掉完整片段开关后，完全相同行直接不渲染，只显示真实变化的删除行红 `-` 与新增行绿 `+`，消除重复。
- **行内字符高亮**：替换对再做字符级 diff，用下划线在行内标出真正改动的字符，而不是整行糊在一起。
- **替换配对**：删增行数相等时按位置逐一配对，一整段中文改写也能保留行内高亮；行数不等时按行相似度做单调对齐，表头对表头、数据行对数据行，只有多出来的行单独显示；一行都配不上时回退按位置配对，不再整块红绿糊在一起。
- **近线性算法**：先做公共前缀/后缀收缩线性，仅对中间小差异带运行 Myers diff，复杂度与差异量成正比而非平方，超大文件也流畅。
- **单行过长保护**：一行改动区超过 512 字符时不再逐字符对齐，整段标成改动；行级差异超过 600 行同样退化为整块删除加新增，宁可不精细也不让页面卡死。
- **默认收起**：卡片默认一行摘要，点开才显示 diff 体，不刷屏。
- **长 diff 二次折叠**：展开后若行数超 14 行，折成头 +「⋯ 展开其余 N 行」+ 尾，点开才全量。
- **对齐原生观感**：字号、圆角、配色复用内置 DiffBlock/ToolRow 同一批 `--dsw-*` 主题变量，视觉上就是原生卡片。
- **复制与统计**：复制成 markdown diff 代码块，块前写相对路径，删除行 `-`、新增行 `+`、未变化行一个空格前缀；底部 `└ +A -R · N file(s)` 变更统计。
- **单文件与多文件**：`edit` / `write` / `apply_patch` 全部接管，覆盖新建只显示绿色新增，纯删、多 hunk 等场景。`apply_patch` 的 add / update 按补丁里的 hunk 解析，多 hunk 逐个显示；含 delete 的补丁在 settle 后改用 `meta.diffs` 呈现已删除的旧内容。多文件依次列出全部路径。
- **PTC 模式兼容**：`run_code` 子调用中的 `edit` / `write` / `apply_patch` 同样显示优化后的修改 diff，通过 `callId` 中的 `:code:` 标记识别子调用。注意 `write` 是全文件覆写，无旧内容，只能显示全新增；想看精确 diff 应使用 `edit`。
- **接管其他工具**：`extraTools` 让 [dsh-remote-file-system](https://github.com/better-er/dsh-remote-file-system) 的 `edit_remote`、`write_remote`、`apply_patch_remote` 一并使用优化显示，插件已默认开启这三个，参数名或形态不同的工具可逐项覆盖。

## 它长什么样

|  | 效果图 |
| --- | --- |
| 原版 diff | ![原版离谱显示](docs/原版diff.webp) |
| 优化 diff | ![插件优化显示](docs/优化diff.webp) |
| 意图 diff | ![完整展现工具意图](docs/意图diff.webp) |

## 演示视频

光看静态截图不过瘾？看看这个插件的实际演示效果。

| dsh-edit-diff 插件演示 · 66 秒 |
| :---: |
| [![dsh-edit-diff 插件演示](https://i2.hdslb.com/bfs/archive/dd90d9de85da22eae537d53dd77a2034bf841b5e.jpg)](https://www.bilibili.com/video/BV1ect76CENM/) |

四件一起讲的宣传片，中文与日语配音两版同在一个投稿里：

| 文件四件套宣传片 · 一个核心，三个辅助 |
| :---: |
| [![文件四件套宣传片](https://i2.hdslb.com/bfs/archive/8a1e21d2afe4c23f587ed11bd94ef9172ea5651e.jpg)](https://www.bilibili.com/video/BV1EUar6YEp3/) |

## 安装

**从 GitHub 安装**：源码在 `src/`，`lib/` 不入仓库，安装时 npm 会触发 `prepare` 脚本现场构建。

```powershell
dsh plugin --profile web add github:better-er/dsh-edit-diff
```

**从 npm 安装**：包内已含构建产物 `lib/index.js` 与 `lib/client.js`，安装时不再构建。

```powershell
dsh plugin --profile web add dsh-edit-diff
```

两种方式装完都会自动挂载，重启 DSH web 后启用，无需手工编辑任何文件。

## 卸载

```powershell
dsh plugin --profile web remove dsh-edit-diff
```

彻底移除，重启 DSH web 后不再加载。

## 配置

### 完整展现工具意图

设置里打开「质量 diff」这一页，`edit` 型卡片默认按 `old_string` 与 `new_string` 的全部内容逐行显示，未变化的行也在内。关掉「显示完整片段」开关后只显示真实差异行。

开关写的是 `showFullSnippet`，默认 `true`，也可以在 profile 的 `cordis.patch.yml` 里直接关掉：

```yaml
- id: dsh-edit-diff
  config:
    showFullSnippet: false
```

### 额外工具

`extraTools` 列出 `edit`、`write` 与 `apply_patch` 之外要接管的工具。每条写工具名和读取参数用的参数名，参数名省略时按 `file_path`、`old_string`、`new_string`、`content` 取值；声明 `kind: patch` 时按 `apply_patch` 补丁格式解析，补丁参数名默认为 `input`，可用 `inputKey` 覆盖。

插件自带的 `cordis.patch.yml` 已经默认接管 [dsh-remote-file-system](https://github.com/better-er/dsh-remote-file-system) 的这三个远程工具：

```yaml
- insert:
    - id: dsh-edit-diff
      name: dsh-edit-diff
      config:
        extraTools:
          - name: edit_remote
          - name: write_remote
          - name: apply_patch_remote
            kind: patch
```

它们的参数名和原生一致，只写名字即可。参数名不同的工具再补：

```yaml
    extraTools:
      - name: some_tool
        pathKey: target
        oldKey: before
        newKey: after
        contentKey: body
```

要改这份默认，在 profile 的 `cordis.patch.yml` 里按 id 覆盖：

```yaml
- id: dsh-edit-diff
  config:
    extraTools:
      - name: some_tool
```

判断规则：参数里同时有旧文本与新文本就按 `edit` 型渲染，否则有整文件内容就按 `write` 型渲染。

`apply_patch` 已内置接管，无需写进 `extraTools`。

配置经 settings 命名空间 `dsh-edit-diff` 送到浏览器端，settings 变化会让浏览器端重建这批 key 的注册。

## 要求与开发

- 是**标准形态的 dsh client 插件**，声明 `dsh.client`，导出 `./client`。
- 同时声明了 `dsh.bundle`，因此也是一个**自挂载的 bundle 层插件**：用 `dsh plugin --profile <name> add` 从 GitHub 安装后，会被自动识别为 profile layer 并挂载，无需手工写组合 entry。
- 主机端半身在 `ctx.inject(['settings'], ...)` 子级里以 effect 注册 `settings.configure({ auto: false }, ctx.fiber)`，声明本插件自带配置页面；配置字段用 `.volatile()` 声明后才会出现在设置表单中。浏览器端拿不到 cordis 配置，改用 `ctx.configForms.get('dsh-edit-diff')` 读解析后的值，这是双半插件传配置的唯一通道。
- **UI 挂载点**：接管 keyed 槽位 `tool.call.toolview` 的 `edit`、`write` 与 `apply_patch` 三个 key，以及 `extraTools` 里声明的每个工具名；另在 `settings.section` 槽位注册「质量 diff」设置页，开关经 remote settings 写回 profile。
- **遮蔽而非冲突**：注册时显式传 `priority: -1`低于内置 `file-mutation-toolview` 的默认 0，用更低优先级遮蔽默认渲染，而不是在同一优先级上 clash。
- **PTC 模式**：通过 `callId` 包含 `:code:` 判断是否为 `run_code` 子调用，从 `argsRaw` 中提取 `old_string`/`new_string` 即 `edit` 或 `content` 即 `write` 动态构建 diff。
- **构建型**：TypeScript 源码位于 `src/`，`pnpm build` 通过 tsdown 生成 `lib/index.js`、`lib/index.d.ts`、`lib/client.js` 与 sourcemap，运行时只加载 `lib/` 发布产物。
- diff 算法就地内联，`apply_patch` 解析复用 `@deepseek-ai/dsh-fs-patch` 并打进客户端 bundle；浏览器端只向宿主模块表请求 react 与 `@deepseek-ai/dsh-client-ui-primitives`，主机端向宿主解析 `@deepseek-ai/schemastery`。

本地开发：

```powershell
pnpm install
pnpm typecheck
pnpm build
```

改完源码需重新 `pnpm build`，DSH web 的 HMR 观察到 `lib/client.js` 变化后自动重载。

## 许可

本项目采用 [MITNC-1.0](./LICENSE)，允许修改、分发和商用。授权范围不包括 Anthropic 及第 2 条列明的其他主体。 [NOTICE](./NOTICE) 列出的第三方贡献沿用原 MIT 许可。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
