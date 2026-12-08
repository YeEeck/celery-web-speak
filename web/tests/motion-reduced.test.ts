import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 减少动态效果的数据契约（票 09）：tokens.css 是唯一真源，这里只读它。
// 规格要求「整体替换」而不是逐条覆盖各动效——所以断言的对象是三条弹簧 token 本身：
// ① 它们都在 reduce 块里被重新定义过（且与默认值不同）；
// ② 替换后的曲线是线性、无过冲的；
// ③ 弹簧时长被压短，且本档所有动效时长收成同一档（只保留透明度过渡的时长预算）。

const stylesDir = fileURLToPath(new URL('../src/styles/', import.meta.url))
const tokensCss = readFileSync(join(stylesDir, 'tokens.css'), 'utf8')

const SPRING_TIERS = ['subtle', 'snappy', 'bouncy'] as const
const DURATION_TOKENS = [
  '--motion-instant',
  '--motion-float',
  '--motion-spatial',
  '--motion-exit-float',
  '--motion-exit-spatial',
] as const

// 从样式表里切出一个 @media 块（按花括号配平，不靠缩进或换行格式）。
function mediaBlock(css: string, query: string): string {
  const marker = '@media (' + query + ')'
  const start = css.indexOf(marker)
  assert.ok(start >= 0, 'tokens.css 里没有 ' + marker)
  const open = css.indexOf('{', start)
  assert.ok(open > start, marker + ' 没有块体')
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1
    else if (css[index] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(start, index + 1)
    }
  }
  throw new Error(marker + ' 的花括号不配平')
}

// 计算样式/样式表里的时长是序列化字符串（"220ms" / ".22s"），比毫秒数。
function parseDurationMs(value: string): number {
  const number = Number.parseFloat(value)
  if (!Number.isFinite(number)) return Number.NaN
  return value.endsWith('ms') ? number : number * 1000
}

// 变量名以 -- 开头，用纯字符串查找比现拼正则安全（不用转义、也不会误匹配别的前缀）。
function declaredValue(css: string, name: string): string {
  const marker = name + ':'
  const start = css.indexOf(marker)
  assert.ok(start >= 0, '没有找到 ' + name)
  const end = css.indexOf(';', start)
  assert.ok(end > start, name + ' 没有以分号结尾')
  return css.slice(start + marker.length, end).trim()
}

function springSamples(value: string): number[] {
  assert.ok(value.startsWith('linear('), '期望 linear() 曲线，实际是 ' + value)
  assert.ok(value.endsWith(')'), 'linear() 曲线缺少右括号：' + value)
  return value.slice('linear('.length, -1).split(',').map((sample) => Number(sample.trim()))
}

const reducedTokens = mediaBlock(tokensCss, 'prefers-reduced-motion: reduce')

test('三条弹簧 token 在减少动态效果下被整体替换过（不是沿用默认曲线）', () => {
  for (const tier of SPRING_TIERS) {
    const name = '--motion-spring-' + tier
    const fallback = declaredValue(tokensCss, name)
    const reduced = declaredValue(reducedTokens, name)
    assert.notEqual(reduced, fallback, name + ' 在减少动态效果下必须换成另一条曲线，否则等于没有替换')
  }
})

test('替换后的弹簧曲线是线性等价物：端点 0/1、不过冲、单调', () => {
  for (const tier of SPRING_TIERS) {
    const name = '--motion-spring-' + tier
    const samples = springSamples(declaredValue(reducedTokens, name))
    assert.ok(samples.length >= 2, name + ' 至少要有两个采样点')
    assert.ok(samples.every((sample) => Number.isFinite(sample)), name + ' 有不是数值的采样点')
    assert.equal(samples[0], 0, name + ' 的起点必须精确为 0')
    assert.equal(samples[samples.length - 1], 1, name + ' 的终点必须精确为 1')
    // 线性、无过冲：所有采样点落在 [0, 1] 内，没有越过 1 之后再摆回来。
    assert.ok(samples.every((sample) => sample >= 0 && sample <= 1), name + ' 出现了过冲（采样点超出 [0, 1]）')
    // 单调不减：过冲的往复运动是前庭敏感用户的主要触发源，替换后必须单调。
    for (let index = 1; index < samples.length; index += 1) {
      assert.ok(
        samples[index] >= samples[index - 1],
        name + ' 在第 ' + index + ' 个采样点回摆了：' + samples[index - 1] + ' → ' + samples[index],
      )
    }
  }
})

test('弹簧时长在减少动态效果下压短（关系断言，不钉具体毫秒数）', () => {
  for (const tier of SPRING_TIERS) {
    const name = '--motion-dur-spring-' + tier
    const fallback = parseDurationMs(declaredValue(tokensCss, name))
    const reduced = parseDurationMs(declaredValue(reducedTokens, name))
    assert.ok(Number.isFinite(fallback) && Number.isFinite(reduced), name + ' 的时长应可读')
    assert.ok(reduced < fallback, name + ' 在减少动态效果下应压短（' + reduced + 'ms < ' + fallback + 'ms）')
  }
})

test('本档所有动效时长收成同一档，且比默认档短（透明度是唯一保留过渡的属性）', () => {
  const reducedDurations = DURATION_TOKENS.map((name) => parseDurationMs(declaredValue(reducedTokens, name)))
  assert.ok(reducedDurations.every((value) => Number.isFinite(value) && value > 0), '本档每个时长 token 都应可读且为正')
  assert.equal(new Set(reducedDurations).size, 1, '整体替换：本档所有动效时长应收成同一档')
  for (const name of DURATION_TOKENS) {
    const fallback = parseDurationMs(declaredValue(tokensCss, name))
    assert.ok(reducedDurations[0] < fallback, name + ' 在本档应比默认档短')
  }
  // 覆盖必须挂在 :root 上：写进某个 [data-theme] 块的话，切换主题时这份替换会丢。
  assert.ok(reducedTokens.indexOf(':root') >= 0, '减少动态效果的 token 覆盖应留在 :root 上')
})
