// dsh-edit-diff 浏览器端源码，由 tsdown 构建为标准 dsh client bundle。
//
// 构建产物通过 window.__ModuleLoader__.load 注册模块表条目，React 由宿主模块加载器解析。
// 默认导出 Cordis 插件对象，由浏览器内核挂载。
//
// 接管 edit/write/apply_patch 工具卡片：内置 DiffBlock 对新旧全文逐行染色且不做行级匹配，相同行在红绿两区各渲染一遍。
// 本插件接管 tool.call.toolview 的 edit/write/apply_patch key，用近线性行级 diff 跳过相同行，替换行做字符级下划线高亮。
// 单行改动区过大时跳过逐字符对齐，整段标记，避免 Myers 的平方级 trace 把页面拖死。
// 视觉对齐内置 DiffBlock/ToolRow。卡片默认收起，长 diff 二次折叠。
//
// PTC 模式下 run_code 子调用中的 edit/write 同样显示去重 diff，按 callId 的 :code: 标记识别，从 argsRaw 动态构建。

import * as React from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import type { PatchOperation } from '@deepseek-ai/dsh-fs-patch'

/** 文档对象，非浏览器环境下为 null。 */
const DOC: Document | null = typeof document !== 'undefined' ? document : null

/** 单条 diff 操作，a 与 b 是两侧序列下标，缺失侧为 -1。 */
type DiffOpType = 'same' | 'del' | 'add'

interface DiffOp {
  type: DiffOpType
  a: number
  b: number
}

/** 行内高亮区间，左闭右开。 */
type CharRange = readonly [number, number]

/** 渲染行种类，path 为文件标题行，mid 为二次折叠提示行，plain 为片段内未变化的行。 */
type LineKind = 'del' | 'add' | 'path' | 'mid' | 'plain'

interface RenderLine {
  kind: LineKind
  text: string
  hl: CharRange[]
}

/** 单个文件的改动对，oldText 为 null 表示新建。 */
interface FileDiff {
  path: string
  oldText: string | null
  newText: string
}

/** 卡片状态。 */
type CardState = 'running' | 'stopped' | 'error' | 'ok'

/** 卡片模型，由 block 推导出的渲染所需全部数据。 */
interface CardModel {
  title: string
  summary: string
  filePath: string | undefined
  state: CardState
  diffs: FileDiff[] | null
  /** diff 是否取自 old_string/new_string 片段，是则连未变化的行一起显示。 */
  snippet: boolean
  output: string | null
}

/** 工具调用的参数面，running 与 settled 两态的字段位置不同。 */
interface CallFace {
  name?: unknown
  argsRaw?: unknown
}

/** 工具卡片数据块，字段一律按 unknown 收窄。 */
interface ToolBlock {
  kind?: unknown
  isError?: unknown
  error?: { name?: unknown; code?: unknown }
  meta?: unknown
  callId?: unknown
  parentCallId?: unknown
  argsRaw?: unknown
  name?: unknown
  call?: CallFace
  content?: unknown
  callView?: unknown
  resultView?: unknown
}

/** 组件 props，来自 tool.call.toolview 槽位。 */
interface DiffCardProps {
  block: ToolBlock
  cwd?: string
  toolName?: string
  openFile?: (path: string) => void
  inspect?: () => void
}

/** 槽位注册参数，工具卡片用 key，设置页用 id/order/label。 */
interface SlotOptions {
  name: string
  key?: string
  priority?: number
  id?: string
  order?: number
  label?: string
}

/** 宿主 slots 服务的最小子集。 */
interface SlotsService {
  inject(name: string, register: () => void | (() => void)): () => void
  register(options: SlotOptions, component: React.ComponentType<any>): () => void
}

/** 宿主 timer 服务的最小子集。 */
interface TimerService {
  timeout(callback: () => void, ms: number): unknown
}

/** Cordis 上下文的最小子集，插件只用到 get、inject 与 effect。 */
interface PluginContext {
  get?(name: string): unknown
  inject?(deps: readonly string[], callback: (ctx: PluginContext) => void): void
  effect(callback: () => void | (() => void)): (() => void) | void
}

// ==================== 额外工具的参数名 ====================

/** 浏览器端读到的 extraTools 条目。 */
interface ExtraToolConfig {
  name: string
  kind?: 'patch'
  pathKey?: string
  oldKey?: string
  newKey?: string
  contentKey?: string
  inputKey?: string
}

/** settings 命名空间 dsh-edit-diff 的解析值。 */
interface PluginConfig {
  /** 为 true 时完整展现工具意图，按 old_string 与 new_string 的全部内容显示。 */
  showFullSnippet?: boolean
  extraTools?: ExtraToolConfig[]
}

/** 当前生效的卡片设置，由配置订阅写入，卡片各自订阅它重渲染。 */
const cardSettings = {
  showFullSnippet: true,
  listeners: new Set<() => void>(),
}

/** 改写「显示完整片段」开关并通知所有已挂载卡片。 */
function setShowFullSnippet(value: boolean): void {
  if (cardSettings.showFullSnippet === value) return
  cardSettings.showFullSnippet = value
  for (const listener of cardSettings.listeners) listener()
}

/** 客户端配置表单服务的最小子集。 */
interface ConfigFormsService {
  get<T>(entryId: string): ConfigFormFace<T>
}

/** 一个 profile entry 的配置表单读取面。 */
interface ConfigFormFace<T> {
  getSnapshot(): { value: T | undefined }
  subscribe(listener: () => void): () => void
}

/** 读取工具参数用的参数名。 */
interface KeySpec {
  pathKey: string
  oldKey: string
  newKey: string
  contentKey: string
}

/** 原生 edit 与 write 的参数名，也是未声明覆盖时的默认值。 */
const DEFAULT_SPEC: KeySpec = { pathKey: 'file_path', oldKey: 'old_string', newKey: 'new_string', contentKey: 'content' }

/** 额外接管的 edit/write 型工具名到参数名，由 settings 的 extraTools 填充。 */
const extraSpecs = new Map<string, KeySpec>()

/** 额外接管的 patch 型工具名到补丁参数名，由 settings 的 extraTools 填充。 */
const extraPatchKeys = new Map<string, string>()

/** 把配置条目补全成完整参数名。 */
function toKeySpec(tool: ExtraToolConfig): KeySpec {
  return {
    pathKey: tool.pathKey ?? DEFAULT_SPEC.pathKey,
    oldKey: tool.oldKey ?? DEFAULT_SPEC.oldKey,
    newKey: tool.newKey ?? DEFAULT_SPEC.newKey,
    contentKey: tool.contentKey ?? DEFAULT_SPEC.contentKey,
  }
}

/** apply_patch 的 wire 工具名。 */
const PATCH_TOOL = 'apply_patch'

/** 取 patch 型工具读取补丁文本的参数名，非 patch 工具返回 null。 */
function patchInputKeyFor(toolName: string | undefined): string | null {
  if (toolName === PATCH_TOOL) return 'input'
  if (toolName === undefined) return null
  return extraPatchKeys.get(toolName) ?? null
}

/** 取工具名对应的参数名，非本插件接管的工具返回 null。 */
function specFor(toolName: string | undefined): KeySpec | null {
  if (toolName === 'edit' || toolName === 'write') return DEFAULT_SPEC
  if (toolName === undefined) return null
  return extraSpecs.get(toolName) ?? null
}

// ==================== 近线性 diff 核心 ====================

/** 行级 Myers 的编辑距离上限，超过就按整块删除加新增处理。上限按平方成本定：1500 时要跑一秒多。 */
const MAX_LINE_DIFF_EDIT = 600

/** 单行替换对的字符级 diff 规模上限，按两侧改动区字符数之和计。 */
const MAX_INLINE_CHAR_DIFF = 512

/** 行级 Myers：前缀/后缀收缩后仅对中间核心区跑 diff，返回 op 数组。maxD 限制编辑距离，超过直接退化为整块替换。 */
function myersDiff(aList: readonly string[], bList: readonly string[], maxD: number = Infinity): DiffOp[] {
  const N = aList.length
  const M = bList.length
  const max = N + M
  let prev: Record<number, number> = { 1: 0 }
  const trace: Array<Record<number, number>> = []
  let dMax = 0
  let found = false
  for (let d = 0; d <= max && d <= maxD; d++) {
    trace.push({ ...prev })
    const cur: Record<number, number> = {}
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && (prev[k - 1] ?? -Infinity) < (prev[k + 1] ?? -Infinity))) x = prev[k + 1] ?? 0
      else x = (prev[k - 1] ?? -1) + 1
      let y = x - k
      while (x < N && y < M && aList[x] === bList[y]) { x++; y++ }
      cur[k] = x
      if (x >= N && y >= M) { dMax = d; found = true; break }
    }
    prev = cur
    if (found) break
  }
  if (!found) {
    const ops: DiffOp[] = []
    for (let i = 0; i < N; i++) ops.push({ type: 'del', a: i, b: -1 })
    for (let j = 0; j < M; j++) ops.push({ type: 'add', a: -1, b: j })
    return ops
  }
  const ops: DiffOp[] = []
  let x = N
  let y = M
  for (let d = dMax; d > 0; d--) {
    const t = trace[d] ?? {}
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && (t[k - 1] ?? -Infinity) < (t[k + 1] ?? -Infinity))) prevK = k + 1
    else prevK = k - 1
    const prevX = t[prevK] ?? 0
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) { ops.push({ type: 'same', a: x - 1, b: y - 1 }); x--; y-- }
    if (x === prevX) { ops.push({ type: 'add', a: -1, b: y - 1 }); y-- }
    else { ops.push({ type: 'del', a: x - 1, b: -1 }); x-- }
  }
  while (x > 0 && y > 0) { ops.push({ type: 'same', a: x - 1, b: y - 1 }); x--; y-- }
  ops.reverse()
  return ops
}

/** 行级 diff：线性前缀/后缀收缩，仅对中间核心区跑 Myers。 */
function lineDiff(aLines: readonly string[], bLines: readonly string[]): DiffOp[] {
  let p = 0
  const minLen = Math.min(aLines.length, bLines.length)
  while (p < minLen && aLines[p] === bLines[p]) p++
  let s = 0
  const al = aLines.length
  const bl = bLines.length
  while (s < minLen - p && aLines[al - 1 - s] === bLines[bl - 1 - s]) s++
  const ops: DiffOp[] = []
  for (let i = 0; i < p; i++) ops.push({ type: 'same', a: i, b: i })
  const aMid = aLines.slice(p, al - s)
  const bMid = bLines.slice(p, bl - s)
  for (const op of myersDiff(aMid, bMid, MAX_LINE_DIFF_EDIT)) {
    ops.push({ type: op.type, a: op.a === -1 ? -1 : op.a + p, b: op.b === -1 ? -1 : op.b + p })
  }
  for (let i = 0; i < s; i++) ops.push({ type: 'same', a: al - s + i, b: bl - s + i })
  return ops
}

/** 把字符级 op 汇总成高亮区间 [start, end)。 */
function charRanges(ops: readonly DiffOp[]): { del: CharRange[]; add: CharRange[] } {
  const delIdx: number[] = []
  const addIdx: number[] = []
  for (const op of ops) {
    if (op.type === 'del') delIdx.push(op.a)
    else if (op.type === 'add') addIdx.push(op.b)
  }
  const mk = (idx: number[]): CharRange[] => {
    if (idx.length === 0) return []
    idx.sort((a, b) => a - b)
    const out: CharRange[] = []
    let start = idx[0] as number
    let end = start
    for (let i = 1; i < idx.length; i++) {
      const value = idx[i] as number
      if (value === end + 1) end = value
      else { out.push([start, end + 1]); start = value; end = value }
    }
    out.push([start, end + 1])
    return out
  }
  return { del: mk(delIdx), add: mk(addIdx) }
}

/** 码点下标到 UTF-16 偏移的映射，末尾补上字符串长度，供渲染时 slice。 */
function codePointOffsets(s: string): number[] {
  const out = [0]
  let offset = 0
  for (const ch of s) {
    offset += ch.length
    out.push(offset)
  }
  return out
}

/**
 * 单行替换对的字符级高亮。
 *
 * 先做公共前缀/后缀收缩，仅对中间改动区跑 Myers。改动区超过 MAX_INLINE_CHAR_DIFF 时放弃逐字符对齐，
 * 整段标成改动：一段两千字符、内容完全不同的行会让 trace 按 D² 膨胀到上百万条键值对，浏览器直接无响应。
 */
function lineHighlight(oldStr: string, newStr: string): { del: CharRange[]; add: CharRange[] } {
  const a = [...oldStr]
  const b = [...newStr]
  const minLen = Math.min(a.length, b.length)
  let p = 0
  while (p < minLen && a[p] === b[p]) p++
  let s = 0
  while (s < minLen - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const aMidLen = a.length - s - p
  const bMidLen = b.length - s - p
  if (aMidLen <= 0 && bMidLen <= 0) return { del: [], add: [] }
  const offA = codePointOffsets(oldStr)
  const offB = codePointOffsets(newStr)
  const toRange = (offsets: number[], start: number, end: number): CharRange => [offsets[start] ?? 0, offsets[end] ?? 0]
  if (aMidLen + bMidLen > MAX_INLINE_CHAR_DIFF) {
    return {
      del: aMidLen <= 0 ? [] : [toRange(offA, p, p + aMidLen)],
      add: bMidLen <= 0 ? [] : [toRange(offB, p, p + bMidLen)],
    }
  }
  const ranges = charRanges(myersDiff(a.slice(p, a.length - s), b.slice(p, b.length - s)))
  const shift = (list: CharRange[], offsets: number[]): CharRange[] =>
    list.map(([start, end]) => toRange(offsets, start + p, end + p))
  return { del: shift(ranges.del, offA), add: shift(ranges.add, offB) }
}

function contentLines(text: string): string[] {
  if (text === '') return []
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n')
}

/** 不等长替换块的对齐上限，行数与字符总量都卡住，超限退回整块显示。 */
const MAX_ALIGN_LINES = 200
const MAX_ALIGN_CHARS = 200_000

/** 行相似度低于这个值就不配对，避免无关行被硬凑成一对。 */
const MIN_PAIR_SIMILARITY = 0.5

/** 行相似度：公共前后缀合计占较长行的比例，线性于行长。 */
function lineSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1
  const minLen = Math.min(a.length, b.length)
  let p = 0
  while (p < minLen && a[p] === b[p]) p++
  let s = 0
  while (s < minLen - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  return (p + s) / maxLen
}

/**
 * 单调对齐替换块两侧的行，返回 [删除行下标, 新增行下标] 序列；超过规模上限返回 null。
 *
 * 两侧行数相等时按位置逐一配对，不做相似度筛选：一整段中文改写常常只有少量字词保留，
 * 相似度远低于阈值，但一侧的唯一一行本来就只能对另一侧的唯一一行，放弃配对只会让行内高亮全部消失。
 * 行数不等时按相似度做单调对齐，避免无关行被硬凑；若一行都没配上，说明整块被重写，回退成按位置配对，
 * 否则用户看到的是一整片没有下划线的红绿行，和内置卡片没区别。
 */
function alignBlock(olds: readonly string[], adds: readonly string[]): Array<[number, number]> | null {
  const n = olds.length
  const m = adds.length
  if (n === 0 || m === 0) return []
  if (n !== m && n + m > MAX_ALIGN_LINES) return null
  let chars = 0
  for (const line of olds) chars += line.length
  for (const line of adds) chars += line.length
  if (chars > MAX_ALIGN_CHARS) return null
  if (n === m) return olds.map((_, i): [number, number] => [i, i])

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  const from: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const up = dp[i - 1]![j] as number
      const left = dp[i]![j - 1] as number
      let best = up
      let move = 0
      if (left > best) { best = left; move = 1 }
      const sim = lineSimilarity(olds[i - 1] as string, adds[j - 1] as string)
      if (sim >= MIN_PAIR_SIMILARITY) {
        const diag = (dp[i - 1]![j - 1] as number) + sim
        if (diag > best) { best = diag; move = 2 }
      }
      dp[i]![j] = best
      from[i]![j] = move
    }
  }
  const pairs: Array<[number, number]> = []
  let i = n
  let j = m
  while (i > 0 && j > 0) {
    const move = from[i]![j] as number
    if (move === 2) { pairs.push([i - 1, j - 1]); i--; j-- }
    else if (move === 0) i--
    else j--
  }
  pairs.reverse()
  if (pairs.length === 0) {
    const count = Math.min(n, m)
    return Array.from({ length: count }, (_, index): [number, number] => [index, index])
  }
  return pairs
}

/**
 * 从 ops 构建渲染行。keepSame 为 false 时仅含真实差异，为 true 时未变化的相同行也按顺序输出。
 * 等长替换块按位置配对，不等长按相似度配对，配对行做行内字符高亮。
 */
function buildDiffLines(oldLines: readonly string[], newLines: readonly string[], keepSame: boolean): RenderLine[] {
  const ops = lineDiff(oldLines, newLines)
  const out: RenderLine[] = []
  let i = 0
  while (i < ops.length) {
    const same = ops[i]
    if (same?.type === 'same') {
      if (keepSame) out.push({ kind: 'plain', text: oldLines[same.a] ?? '', hl: [] })
      i++
      continue
    }
    const dStart = i
    while (i < ops.length && ops[i]?.type === 'del') i++
    const addStart = i
    while (i < ops.length && ops[i]?.type === 'add') i++
    const delOps = ops.slice(dStart, addStart)
    const addOps = ops.slice(addStart, i)
    const delTexts = delOps.map(op => oldLines[op.a] ?? '')
    const addTexts = addOps.map(op => newLines[op.b] ?? '')
    const pairs = alignBlock(delTexts, addTexts)
    if (pairs === null) {
      for (const text of delTexts) out.push({ kind: 'del', text, hl: [] })
      for (const text of addTexts) out.push({ kind: 'add', text, hl: [] })
      continue
    }
    let di = 0
    let ai = 0
    for (const [pd, pa] of pairs) {
      while (di < pd) { out.push({ kind: 'del', text: delTexts[di] as string, hl: [] }); di++ }
      while (ai < pa) { out.push({ kind: 'add', text: addTexts[ai] as string, hl: [] }); ai++ }
      const hl = lineHighlight(delTexts[pd] as string, addTexts[pa] as string)
      out.push({ kind: 'del', text: delTexts[pd] as string, hl: hl.del })
      out.push({ kind: 'add', text: addTexts[pa] as string, hl: hl.add })
      di = pd + 1
      ai = pa + 1
    }
    while (di < delTexts.length) { out.push({ kind: 'del', text: delTexts[di] as string, hl: [] }); di++ }
    while (ai < addTexts.length) { out.push({ kind: 'add', text: addTexts[ai] as string, hl: [] }); ai++ }
  }
  return out
}

// ==================== 卡片模型 ====================

/** 收窄外部 diff 数据，字段不合法时返回 null。 */
function narrowDiffs(diffs: unknown): FileDiff[] | null {
  if (!Array.isArray(diffs) || diffs.length === 0) return null
  const out: FileDiff[] = []
  for (const item of diffs as unknown[]) {
    if (item === null || typeof item !== 'object') return null
    const record = item as { path?: unknown; oldText?: unknown; newText?: unknown }
    if (typeof record.path !== 'string') return null
    if (record.oldText !== null && typeof record.oldText !== 'string') return null
    if (typeof record.newText !== 'string') return null
    out.push({ path: record.path, oldText: record.oldText as string | null, newText: record.newText })
  }
  return out
}

/** 取到的 diff 及来源。snippet 为 true 表示取自 old_string/new_string 片段，可连相同行一起显示。 */
interface DiffSource {
  diffs: FileDiff[]
  snippet: boolean
}

/** 从已解析的参数里取 diff：有旧文本与新文本按 edit 渲染，否则有整文件内容按 write 渲染。 */
function intentDiffs(args: Record<string, unknown> | null, spec: KeySpec | null): DiffSource | null {
  if (spec === null || args === null) return null
  const filePath = args[spec.pathKey]
  if (typeof filePath === 'string' && filePath !== '') {
    const oldText = args[spec.oldKey]
    const newText = args[spec.newKey]
    if (typeof oldText === 'string' && typeof newText === 'string') {
      const diffs = narrowDiffs([{ path: filePath, oldText: oldText || null, newText }])
      if (diffs !== null) return { diffs, snippet: true }
    }
    if (typeof args[spec.contentKey] === 'string') {
      const diffs = narrowDiffs([{ path: filePath, oldText: null, newText: args[spec.contentKey] as string }])
      if (diffs !== null) return { diffs, snippet: false }
    }
  }
  return null
}

/** 把 argsRaw 解析成参数对象，不是 JSON 对象时返回 null。 */
function parseArgsRecord(argsRaw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch { return null }
}

/** 从已经解析的参数对象里取补丁工具的操作列表；补丁文本缺失或语法有误时返回 null。 */
function patchOperations(args: Record<string, unknown> | null, inputKey: string = 'input'): PatchOperation[] | null {
  if (args === null) return null
  const input = args[inputKey]
  if (typeof input !== 'string') return null
  try { return parsePatch(input) } catch { return null }
}

/** 从 apply_patch 的操作列表取意图 diff：add 取新增全文，update 按 hunk 逐个取旧行与新行。 */
function patchIntentDiffs(operations: readonly PatchOperation[] | null | undefined): DiffSource | null {
  if (operations === null || operations === undefined) return null
  const diffs: FileDiff[] = []
  for (const operation of operations) {
    if (operation.kind === 'add') {
      diffs.push({ path: operation.path, oldText: null, newText: operation.content })
    } else if (operation.kind === 'update') {
      for (const hunk of operation.hunks) {
        const oldText = hunk.oldLines.join('\n')
        const newText = hunk.newLines.join('\n')
        diffs.push({ path: operation.path, oldText: oldText === '' ? null : oldText, newText })
      }
    }
  }
  return diffs.length === 0 ? null : { diffs, snippet: true }
}

/** 旧版 DSH 的 callView/resultView 里带的 diff。 */
function viewDiffs(view: unknown): DiffSource | null {
  if (view === null || typeof view !== 'object' || (view as { card?: unknown }).card !== 'diff') return null
  const narrowed = narrowDiffs((view as { diffs?: unknown }).diffs)
  return narrowed === null ? null : { diffs: narrowed, snippet: false }
}

/** 从卡片数据块中取出 diff，取不到时回退到参数意图。 */
function extractDiffs(
  block: ToolBlock,
  args: Record<string, unknown> | null,
  spec: KeySpec | null,
  showFullSnippet: boolean,
  patchOps?: readonly PatchOperation[] | null,
): DiffSource | null {
  const done = 'kind' in block
  // PTC 子调用标记：新版 DSH 用 parentCallId；旧版 callId 含 ':code:'，双兼容
  const subCall = block.parentCallId !== void 0 ||
    (typeof block.callId === 'string' && block.callId.includes(':code:'))
  const failed = done && !subCall && block.isError === true
  // 部分应用的 apply_patch 只看 meta 里的真实改动，不再把整份补丁意图当成结果。
  const stopped = done && !subCall && metaStopped(block)
  const patchTool = patchOps !== undefined
  // input 里没有 delete 的旧内容，含 delete 的补丁在 settle 后改读 meta.diffs。
  const patchHasDelete = patchOps !== undefined && patchOps !== null
    && patchOps.some(operation => operation.kind === 'delete')

  // 完整展现意图时改用 old_string/new_string 的全部内容，未变化的行也一并显示。
  if (showFullSnippet && !failed && !stopped && !patchHasDelete) {
    const snippet = intentDiffs(args, spec)
    if (snippet !== null && snippet.snippet) return snippet
    if (patchTool) {
      const patch = patchIntentDiffs(patchOps)
      if (patch !== null) return patch
    }
  }

  // settled 且非错误：取真实应用的 diff，新版 DSH 存放在 block.meta.diffs。
  // 结构与内置 diffCardModel/appliedDiffs 同构，支持多 hunk。
  if (done && !subCall && block.isError !== true) {
    const meta = block.meta
    if (meta !== null && typeof meta === 'object' && !Array.isArray(meta)) {
      const diffs = (meta as { diffs?: unknown }).diffs
      if (Array.isArray(diffs) && diffs.length > 0) {
        const narrowed = narrowDiffs(diffs)
        if (narrowed !== null) return { diffs: narrowed, snippet: false }
      }
    }
  }

  // 子调用 / running / 兜底：没有真实 diff，改为从参数意图推断。
  // running 的 argsRaw/name 在 block 顶层，settled 的挪到 block.call 上，两处兼容。
  // settled 失败同样不显示意图 diff，与内置 diffCardModel 一致。
  if (failed || stopped) return null
  const intent = intentDiffs(args, spec)
  if (intent !== null) return intent
  if (patchTool) {
    const patch = patchIntentDiffs(patchOps)
    if (patch !== null) return patch
  }

  // 旧版 DSH 在 0.1.x 重构前没有以上字段，回退从 callView/resultView 读 diff。
  if (!done) return viewDiffs(block.callView)
  return viewDiffs(block.resultView)
}

/** 汇总工具结果文本。 */
function resultText(block: ToolBlock): string {
  if (!('kind' in block)) return ''
  const parts: string[] = []
  const content = Array.isArray(block.content) ? block.content : []
  for (const item of content as unknown[]) {
    const record = item !== null && typeof item === 'object' ? item as { type?: unknown; text?: unknown } : null
    const isText = record !== null && record.type === 'text' && typeof record.text === 'string'
    parts.push(isText ? record.text as string : JSON.stringify(item))
  }
  if (parts.length === 0 && block.error !== undefined) {
    parts.push(String(block.error.name) + ': ' + String(block.error.code))
  }
  return parts.join('\n')
}

function firstLine(t: string): string {
  const n = t.indexOf('\n')
  return n === -1 ? t : t.slice(0, n)
}

/** 把绝对路径按工作目录去前缀，卡片标题与复制文本共用。 */
function relativePath(filePath: string, cwd: string | undefined): string {
  if (cwd === undefined) return filePath
  const root = cwd.replace(/[/\\]+$/, '')
  if (filePath.startsWith(root + '/') || filePath.startsWith(root + '\\')) return filePath.slice(root.length + 1)
  return filePath
}

/** apply_patch 的 meta.stopped 为 true 时按失败状态显示。 */
function metaStopped(block: ToolBlock): boolean {
  const meta = block.meta
  return meta !== null && typeof meta === 'object' && !Array.isArray(meta)
    && (meta as { stopped?: unknown }).stopped === true
}

/** 由数据块推导卡片模型。 */
function buildCardModel(block: ToolBlock, toolName: string | undefined, cwd: string | undefined, showFullSnippet: boolean): CardModel {
  const done = 'kind' in block
  const spec = specFor(toolName)
  const patchInputKey = patchInputKeyFor(toolName)
  const patchTool = patchInputKey !== null
  const rawArgs = done ? (block.call?.argsRaw ?? '') : (block.argsRaw ?? '')
  const argsRaw = typeof rawArgs === 'string' ? rawArgs : ''
  const state: CardState = !done ? 'running' : block.error?.code === 'interrupted' ? 'stopped' : block.isError === true || metaStopped(block) ? 'error' : 'ok'
  const args = parseArgsRecord(argsRaw)
  const patchOps = patchTool ? patchOperations(args, patchInputKey) : null
  let kind: 'edit' | 'write' | null = toolName === 'edit' ? 'edit' : toolName === 'write' ? 'write' : null
  let filePath: string | undefined
  let summary = ''
  if (args === null) summary = firstLine(argsRaw)
  else if (patchTool) {
    if (patchOps !== null && patchOps.length > 0) {
      const labels = patchOps.map((operation): string => {
        if (operation.kind === 'update' && operation.moveTo !== undefined) {
          return relativePath(operation.path, cwd) + ' → ' + relativePath(operation.moveTo, cwd)
        }
        return relativePath(operation.path, cwd)
      })
      if (patchOps.length === 1) {
        const only = patchOps[0] as PatchOperation
        summary = labels[0] as string
        if (only.kind === 'add' || (only.kind === 'update' && only.moveTo === undefined)) filePath = firstLine(only.path)
        else if (only.kind === 'update' && only.moveTo !== undefined) filePath = firstLine(only.moveTo)
      } else {
        summary = patchOps.length + ' files · ' + labels.join(', ')
      }
    }
  } else {
    const p = (spec === null ? undefined : args[spec.pathKey]) ?? args.path
    if (typeof p === 'string' && p !== '') filePath = firstLine(p)
    if (kind === null && spec !== null) {
      const oldText = args[spec.oldKey]
      const newText = args[spec.newKey]
      if (typeof oldText === 'string' && typeof newText === 'string') kind = 'edit'
      else if (typeof args[spec.contentKey] === 'string') kind = 'write'
    }
    const values = Object.values(args).filter((v): v is string => typeof v === 'string' && v !== '')
    summary = values.length > 0 ? firstLine(values[0] as string) : argsRaw
  }
  if (filePath !== undefined && !patchTool) summary = relativePath(filePath, cwd)
  const title = kind === 'edit' ? 'Edit' : kind === 'write' ? 'Write' : patchTool ? 'Apply patch' : (toolName ?? '')
  const source = extractDiffs(block, args, spec, showFullSnippet, patchTool ? patchOps : undefined)
  const output = done ? (resultText(block) || null) : null
  return { title, summary, filePath, state, diffs: source === null ? null : source.diffs, snippet: source?.snippet ?? false, output }
}

// ==================== 组件 ====================

function DiffCard(props: DiffCardProps): React.ReactElement {
  const { block, cwd, openFile, inspect, toolName } = props
  // open：点行头展开整个卡片；revealed：展开后点「展开其余」显示全部行
  const [open, setOpen] = React.useState(false)
  const [revealed, setRevealed] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  const [showFullSnippet, setShowFullSnippetState] = React.useState(cardSettings.showFullSnippet)
  React.useEffect(() => {
    const listener = (): void => { setShowFullSnippetState(cardSettings.showFullSnippet) }
    cardSettings.listeners.add(listener)
    return () => { cardSettings.listeners.delete(listener) }
  }, [])
  const m = buildCardModel(block, toolName, cwd, showFullSnippet)
  const fileLines = m.diffs === null ? null : m.diffs.map(d => ({ path: relativePath(d.path, cwd), lines: buildDiffLines(contentLines(d.oldText ?? ''), contentLines(d.newText), m.snippet) }))
  const hasAny = fileLines !== null && fileLines.some(f => f.lines.length > 0)
  const displayLines = hasAny ? fileLines : null
  const addCount = displayLines === null ? 0 : displayLines.reduce((sum, f) => sum + f.lines.filter(l => l.kind === 'add').length, 0)
  const delCount = displayLines === null ? 0 : displayLines.reduce((sum, f) => sum + f.lines.filter(l => l.kind === 'del').length, 0)
  const files = m.diffs === null ? 0 : new Set(m.diffs.map(d => d.path)).size
  const hasContent = displayLines !== null || m.output !== null
  const expandable = hasContent
  const status = m.state === 'running' ? '运行中' : m.state === 'error' ? '失败' : m.state === 'stopped' ? '已中断' : null
  const failureSummary = m.state === 'error' && m.output !== null ? firstLine(m.output) : null
  const summaryText = failureSummary !== null ? failureSummary : (m.summary || m.title)
  const fileLink = m.filePath !== undefined && openFile !== undefined && failureSummary === null
  const MAX = 14
  let flatLines: RenderLine[] | null = null
  let hidden = 0
  if (displayLines !== null && open) {
    const rows: RenderLine[] = []
    for (const f of displayLines) {
      rows.push({ kind: 'path', text: f.path, hl: [] })
      rows.push(...f.lines)
    }
    hidden = rows.length - MAX
    if (hidden < 0) hidden = 0
    if (hidden > 0 && !revealed) {
      const headN = Math.ceil(MAX / 2)
      flatLines = [
        ...rows.slice(0, headN),
        { kind: 'mid', text: '⋯ 展开其余 ' + hidden + ' 行', hl: [] },
        ...rows.slice(rows.length - (MAX - headN)),
      ]
    } else {
      flatLines = rows
    }
  }
  const onToggle = (): void => { setOpen(v => !v); setRevealed(false) }
  const onOpenFile = (event: React.MouseEvent): void => {
    event.stopPropagation()
    if (m.filePath !== undefined && openFile !== undefined) openFile(m.filePath)
  }
  const onCopy = (): void => {
    if (copied || displayLines === null) return
    const txt = buildCopyText(displayLines)
    if (txt === '') return
    copyTextIntoClipboard(txt)
    setCopied(true)
    const timeout = timerRef.timeout
    if (timeout !== null) timeout(() => setCopied(false), 1200)
  }
  const rowType = m.title === 'Write' ? 'write' : m.title === 'Edit' ? 'edit' : 'file'
  return React.createElement('div', { className: 'edd-root', 'data-variant': rowType, 'data-state': m.state },
    status !== null && React.createElement('span', { className: 'edd-vh' }, status),
    React.createElement('div', { className: 'edd-row', onClick: onToggle, role: 'button', tabIndex: expandable ? 0 : -1, 'aria-expanded': open },
      React.createElement('span', { className: 'edd-icon' }, '✎'),
      React.createElement('span', { className: 'edd-title' }, m.title),
      summaryText !== '' && React.createElement(React.Fragment, null,
        React.createElement('span', { className: 'edd-sep', 'aria-hidden': true }),
        fileLink
          ? React.createElement('button', { type: 'button', className: 'edd-filelink', onClick: onOpenFile }, summaryText)
          : React.createElement('span', { className: 'edd-summary' + (failureSummary !== null ? ' edd-err' : '') }, summaryText)
      ),
      expandable && React.createElement('span', { className: 'edd-chev' + (open ? ' edd-chev-open' : '') }, '›')
    ),
    React.createElement('div', { className: 'edd-bodyWrap' },
      (flatLines === null ? null : React.createElement('div', { className: 'edd-body' },
        React.createElement('button', { type: 'button', className: 'edd-copy', onClick: onCopy }, copied ? '复制成功' : '复制'),
        flatLines.map((line, idx) => {
          if (line.kind === 'mid') return React.createElement('button', { key: idx, type: 'button', className: 'edd-expand', onClick: () => setRevealed(true) }, line.text)
          const prefix = line.kind === 'del' ? '-' : line.kind === 'add' ? '+' : ''
          const kids: React.ReactNode[] = []
          if (prefix !== '') kids.push(React.createElement('span', { key: 'p', className: 'edd-marker' }, prefix))
          if (line.kind === 'del' || line.kind === 'add') {
            if (line.text.length === 0) {
              kids.push(React.createElement('span', { key: 'e', className: 'edd-empty' }, '␣'))
            } else if (line.hl.length > 0) {
              let last = 0
              for (const range of line.hl) {
                if (range[0] > last) kids.push(React.createElement('span', { key: 't' + last, className: 'edd-plain' }, line.text.slice(last, range[0])))
                kids.push(React.createElement('span', { key: 'h' + range[0], className: 'edd-hl' }, line.text.slice(range[0], range[1])))
                last = range[1]
              }
              if (last < line.text.length) kids.push(React.createElement('span', { key: 't' + last, className: 'edd-plain' }, line.text.slice(last)))
            } else {
              kids.push(React.createElement('span', { key: 't', className: 'edd-plain' }, line.text))
            }
          } else {
            kids.push(React.createElement('span', { key: 't', className: 'edd-plain' }, line.text))
          }
          return React.createElement('div', { key: idx, className: 'edd-line ' + (line.kind === 'del' ? 'edd-del' : line.kind === 'add' ? 'edd-add' : line.kind === 'path' ? 'edd-path' : 'edd-plain-line') }, kids)
        })
      )),
      open && m.output !== null && flatLines === null && React.createElement('div', { className: 'edd-io' },
        React.createElement('span', { className: 'edd-iolabel' }, 'OUT'),
        React.createElement('span', { className: 'edd-iotext' }, m.output)
      ),
      open && ((flatLines !== null && flatLines.length > 0) || m.output !== null) && React.createElement('div', { className: 'edd-foot' }, '└ +' + addCount + ' -' + delCount + ' · ' + files + ' file' + (files === 1 ? '' : 's')),
      open && React.createElement('div', { className: 'edd-actions' },
        inspect !== undefined && ((flatLines !== null && flatLines.length > 0) || m.output !== null) && React.createElement('button', { type: 'button', className: 'edd-inspect', onClick: inspect }, 'Inspect')
      )
    )
  )
}

/** 复制用的代码围栏，长度必须超过正文里最长的反引号串，否则内容会提前闭合围栏。 */
function fenceFor(body: string): string {
  let longest = 2
  for (const run of body.match(/`+/g) ?? []) {
    if (run.length > longest) longest = run.length
  }
  return '`'.repeat(longest + 1)
}

/** 把各文件的显示行拼成 markdown diff 代码块，块前写文件路径，粘贴到文档里直接是 diff 块。 */
function buildCopyText(fileLines: readonly { path: string; lines: readonly RenderLine[] }[]): string {
  const blocks: string[] = []
  for (const file of fileLines) {
    const body = file.lines
      .filter(line => line.kind === 'del' || line.kind === 'add' || line.kind === 'plain')
      .map(line => line.kind === 'del' ? '-' + line.text : line.kind === 'add' ? '+' + line.text : ' ' + line.text)
      .join('\n')
    if (body === '') continue
    const fence = fenceFor(body)
    blocks.push(file.path + '\n\n' + fence + 'diff\n' + body + '\n' + fence)
  }
  return blocks.join('\n\n')
}

// ==================== 设置页 ====================

/** 设置表单的命名空间，与包名一致。 */
const SETTINGS_NS = 'dsh-edit-diff'

/** 一个命名空间的设置表单视图。 */
interface NamespaceView {
  ns: string
  value: unknown
  revision: number
}

/** describe 的返回结构，只取用到的字段。 */
interface DescribeValue {
  writable: boolean
  namespaces: NamespaceView[]
}

/** 远端调用统一的结果信封。 */
type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: { message?: string } }

/** 设置远端接口。 */
interface SettingsRemote {
  describe(): Promise<RemoteResult<DescribeValue>>
  update(ns: string, patch: Record<string, unknown>, revision?: number): Promise<RemoteResult<NamespaceView>>
}

/** 从配置值里读完整片段开关，缺省按开启处理。 */
function readShowFullSnippet(value: unknown): boolean {
  return !(typeof value === 'object' && value !== null && (value as { showFullSnippet?: unknown }).showFullSnippet === false)
}

/** 远端失败转成一行可读文案。 */
function remoteFailure(error: { message?: string } | undefined): string {
  const message = error?.message
  return typeof message === 'string' && message.trim() !== '' ? message : '设置写入失败'
}

/** 设置页里的一行开关，沿用内置设置页的行样式。 */
function EditDiffSettings(props: { remote?: SettingsRemote }): React.ReactElement {
  const { remote } = props
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'saving' | 'error'>('loading')
  const [writable, setWritable] = React.useState(false)
  const [snippet, setSnippet] = React.useState(cardSettings.showFullSnippet)
  const [message, setMessage] = React.useState<string | null>(null)
  const revisionRef = React.useRef(0)

  React.useEffect(() => {
    let alive = true
    void (async () => {
      if (remote === undefined) {
        setStatus('error')
        setMessage('设置服务不可用，无法读写配置。')
        return
      }
      let result
      try {
        result = await remote.describe()
      } catch (error) {
        if (alive) { setStatus('error'); setMessage(String(error)) }
        return
      }
      if (!alive) return
      if (!result.ok) { setStatus('error'); setMessage(remoteFailure(result.error)); return }
      const view = result.value.namespaces.find(entry => entry.ns === SETTINGS_NS)
      if (view === undefined) { setStatus('error'); setMessage('找不到本插件的配置条目，可能尚未挂载。'); return }
      const current = readShowFullSnippet(view.value)
      revisionRef.current = view.revision
      setWritable(result.value.writable)
      setSnippet(current)
      setShowFullSnippet(current)
      setStatus('ready')
    })()
    return () => { alive = false }
  }, [remote])

  const save = (next: boolean): void => {
    if (remote === undefined) return
    setStatus('saving')
    setMessage(null)
    void (async () => {
      let result
      try {
        result = await remote.update(SETTINGS_NS, { showFullSnippet: next }, revisionRef.current)
      } catch (error) {
        setStatus('error'); setMessage(String(error)); return
      }
      if (!result.ok) { setStatus('error'); setMessage(remoteFailure(result.error)); return }
      const applied = readShowFullSnippet(result.value.value)
      revisionRef.current = result.value.revision
      setSnippet(applied)
      setShowFullSnippet(applied)
      setStatus('ready')
    })()
  }

  if (status === 'loading') {
    return React.createElement('div', { className: 'edd-set' },
      React.createElement('p', { className: 'edd-set-desc' }, '读取设置中…'))
  }
  const disabled = !writable || status === 'saving'
  return React.createElement('div', { className: 'edd-set' },
    React.createElement('p', { className: 'edd-set-desc edd-set-intro' }, '卡片默认完整展现工具调用的意图：edit 取 old_string 与 new_string 的全部内容，apply_patch 取 hunk 的全部上下文行。关闭下面的开关后，只显示真实差异行。'),
    React.createElement('div', { className: 'edd-set-row' },
      React.createElement('div', { className: 'edd-set-text' },
        React.createElement('div', { className: 'edd-set-title' }, '显示完整片段'),
        React.createElement('div', { className: 'edd-set-desc' }, '连 old_string、new_string 或 patch hunk 里未变化的行一起显示。')
      ),
      React.createElement(Switch, { checked: snippet, disabled, label: '显示完整片段', onChange: save })
    ),
    message !== null && React.createElement('p', { className: 'edd-set-error' }, message),
    !writable && status !== 'error' && React.createElement('p', { className: 'edd-set-desc' }, '当前 profile 不接受写入，开关不可用。')
  )
}

// ==================== 剪贴板与样式 ====================

/** 宿主 timer 服务的时间回调，未注入时为 null。 */
const timerRef: { timeout: ((callback: () => void, ms: number) => void) | null } = { timeout: null }

function copyTextIntoClipboard(txt: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined && navigator.clipboard.writeText !== undefined) {
    navigator.clipboard.writeText(txt).catch(() => {})
    return
  }
  if (DOC === null) return
  const ta = DOC.createElement('textarea')
  ta.value = txt
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  DOC.body.appendChild(ta)
  ta.select()
  try { DOC.execCommand('copy') } catch {}
  DOC.body.removeChild(ta)
}

// 视觉对齐内置 DiffBlock / ToolRow：复用同一批主题 token，字号/圆角/背景保持一致。
const CSS = [
  '.edd-root{box-sizing:border-box;color:var(--dsw-alias-label-primary);}',
  '.edd-vh{position:absolute;width:1px;height:1px;clip:rect(0 0 0 0);overflow:hidden;white-space:nowrap;}',
  '.edd-row{display:flex;align-items:center;gap:6px;cursor:pointer;min-height:24px;padding:4px 0;font-size:14px;line-height:24px;}',
  '.edd-icon{color:var(--dsw-alias-label-secondary);flex:none;font-style:normal;}',
  '.edd-title{font-weight:400;flex:none;color:var(--dsw-alias-label-primary);}',
  '.edd-sep{flex:none;width:2px;height:2px;border-radius:1px;margin:0 8px;background:var(--dsw-alias-label-caption);}',
  '.edd-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;line-height:24px;color:var(--dsw-alias-label-tertiary);text-align:left;}',
  '.edd-err{color:var(--dsw-alias-state-error-primary);}',
  '.edd-filelink{flex:1 1 auto;min-width:0;margin:0;padding:0;border:none;background:none;font-family:inherit;font-size:14px;line-height:24px;color:var(--dsw-alias-label-secondary);text-decoration:underline;text-decoration-color:var(--dsw-alias-label-quaternary);text-underline-offset:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;cursor:pointer;}',
  '.edd-filelink:hover{color:var(--dsw-alias-label-primary);text-decoration-color:currentColor;}',
  '.edd-chev{margin-left:auto;color:var(--dsw-alias-label-secondary);flex:none;transition:transform .12s;display:inline-block;}',
  '.edd-chev-open{transform:rotate(90deg);}',
  '.edd-bodyWrap{overflow:hidden;}',
  '.edd-body{position:relative;margin:8px 0;background:var(--dsw-alias-markdown-code-block);border-radius:12px;font:var(--dsw-font-markdown-code-block);overflow-x:auto;overflow-y:hidden;padding:12px 14px 12px 14px;box-sizing:border-box;}',
  '.edd-copy{position:absolute;top:8px;right:12px;z-index:1;background-color:transparent;border:none;padding:0;margin:0;color:var(--dsw-alias-label-secondary);cursor:pointer;font:var(--dsw-font-xs-13);}',
  '.edd-copy:hover{color:var(--dsw-alias-label-primary);}',
  '.edd-path{color:var(--dsw-alias-label-primary);font-weight:600;padding:0 56px 0 0;}',
  '.edd-line{position:relative;min-height:22px;padding-left:2ch;white-space:pre;}',
  '.edd-marker{position:absolute;left:0;top:0;width:1ch;color:inherit;opacity:1;user-select:none;}',
  '.edd-plain-line{color:var(--dsw-alias-label-secondary);}',
  '.edd-del{color:var(--dsw-alias-state-error-primary);}',
  '.edd-add{color:var(--dsw-alias-state-success-primary);}',

  '.edd-plain{white-space:pre;}',
  '.edd-empty{opacity:.5;font-style:italic;}',
  '.edd-hl{text-decoration:underline;text-decoration-thickness:2px;text-decoration-color:currentColor;font-weight:600;}',
  '.edd-expand{display:inline-block;margin:2px 0;padding:1px 0;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:var(--dsw-font-markdown-code-block);text-align:left;}',
  '.edd-expand:hover{color:var(--dsw-alias-label-secondary);}',
  '.edd-foot{padding:0 14px 12px;font:var(--dsw-font-markdown-code-block);color:var(--dsw-alias-label-tertiary);}',
  '.edd-io{padding:8px 14px;}',
  '.edd-iolabel{margin-right:8px;color:var(--dsw-alias-label-caption);font-weight:600;}',
  '.edd-iotext{color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;}',
  '.edd-actions{padding:4px 0 2px 4px;}',
  '.edd-inspect{display:inline-flex;align-items:center;gap:4px;margin:0;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;cursor:pointer;opacity:0;transition:opacity .12s ease;}',
  '.edd-root:hover .edd-inspect,.edd-inspect:focus-visible{opacity:1;}',
  '.edd-inspect:hover{background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-primary);}',
  '.edd-set{display:flex;flex-direction:column;max-width:720px;padding:2px 0 8px;}',
  '.edd-set-intro{margin:0 0 8px;}',
  '.edd-set-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2);}',
  '.edd-set-text{min-width:0;}',
  '.edd-set-title{font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);}',
  '.edd-set-desc{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;word-break:break-word;}',
  '.edd-set-error{margin:8px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);word-break:break-word;}',
].join('')

let styleTag: HTMLStyleElement | null = null

function ensureStyle(): void {
  if (DOC === null || styleTag !== null) return
  const tag = DOC.createElement('style')
  tag.dataset.plugin = 'dsh-edit-diff'
  tag.textContent = CSS
  DOC.head.appendChild(tag)
  styleTag = tag
}

// ==================== 插件 ====================

const plugin = {
  name: 'dsh-edit-diff',
  inject: ['slots', 'std:timer'],
  apply(ctx: PluginContext): void {
    const slots = ctx.get?.('slots') as SlotsService | undefined
    if (slots === undefined) return
    const timer = ctx.get?.('std:timer') as TimerService | undefined
    if (timer !== undefined && typeof timer.timeout === 'function') {
      timerRef.timeout = (callback, ms) => { timer.timeout(callback, ms) }
    }

    ctx.effect(function () {
      ensureStyle()
      return function () {
        if (styleTag !== null && styleTag.parentNode !== null) styleTag.parentNode.removeChild(styleTag)
        styleTag = null
      }
    })

    slots.inject('tool.call.toolview', () => {
      // priority 要低于默认 0，遮蔽 file-mutation-toolview 的 edit/write，最低者渲染。
      // 若也传 0 会在同一 key 上 clash，而非替换。
      const disposeEdit = slots.register({ name: 'tool.call.toolview', key: 'edit', priority: -1 }, DiffCard)
      const disposeWrite = slots.register({ name: 'tool.call.toolview', key: 'write', priority: -1 }, DiffCard)
      const disposePatch = slots.register({ name: 'tool.call.toolview', key: PATCH_TOOL, priority: -1 }, DiffCard)
      return () => {
        disposeEdit()
        disposeWrite()
        disposePatch()
      }
    })

    // 设置页：一个开关控制卡片是否显示 old_string/new_string 的完整片段。
    // remote.settings 是可选依赖，缺服务时卡片照常接管，只是没有开关入口。
    ctx.inject?.(['remote:settings'], (settingsCtx) => {
      const remote = settingsCtx.get?.('remote') as { settings?: SettingsRemote } | undefined
      slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: 'edit-diff',
        order: 45,
        label: '质量 diff',
      }, () => React.createElement(EditDiffSettings, { remote: remote?.settings })))
    })

    // extraTools 经插件 entry 的配置表单到达。没有配置表单时上面两张卡片照常工作。
    if (typeof ctx.inject !== 'function') return
    ctx.inject(['configForms'], (settingsCtx) => {
      const configForms = settingsCtx.get?.('configForms') as ConfigFormsService | undefined
      if (configForms === undefined || typeof configForms.get !== 'function') return
      const scope = configForms.get<PluginConfig>('dsh-edit-diff')
      let disposeExtra: (() => void) | void
      // 配置变化时整批重建：先换参数名表，再重建这批 key 的注册。
      const sync = (): void => {
        if (typeof disposeExtra === 'function') disposeExtra()
        const value = scope.getSnapshot().value
        setShowFullSnippet(readShowFullSnippet(value))
        const tools = Array.isArray(value?.extraTools) ? value.extraTools : []
        extraSpecs.clear()
        extraPatchKeys.clear()
        // slots.inject 返回注销函数，slots.register 也是；两者都要收起来，否则旧注册留在槽位里，下一次 sync 会对同 key 同 priority 再注册一次并抛错。
        const disposers: Array<() => void> = []
        for (const tool of tools) {
          if (tool === null || typeof tool !== 'object') continue
          if (typeof tool.name !== 'string' || tool.name === '') continue
          const toolName = tool.name
          if (toolName === 'edit' || toolName === 'write' || toolName === PATCH_TOOL) continue
          // 同名条目只认第一次。两张表刚清空，命中即已注册过。
          if (extraSpecs.has(toolName) || extraPatchKeys.has(toolName)) continue
          if (tool.kind === 'patch') {
            extraPatchKeys.set(toolName, typeof tool.inputKey === 'string' && tool.inputKey !== '' ? tool.inputKey : 'input')
          } else {
            extraSpecs.set(toolName, toKeySpec(tool))
          }
          disposers.push(slots.inject('tool.call.toolview', () =>
            slots.register({ name: 'tool.call.toolview', key: toolName, priority: -1 }, DiffCard)))
        }
        disposeExtra = () => {
          for (const dispose of disposers) dispose()
        }
      }
      const unsubscribe = scope.subscribe(sync)
      // 配置表单卸载时撤掉订阅，注册本身由各自的 effect 随 fiber 回收。
      ctx.effect(() => () => unsubscribe())
      sync()
    })
  },
}

export default plugin
export const name = plugin.name
export const inject = plugin.inject
export const apply = plugin.apply
