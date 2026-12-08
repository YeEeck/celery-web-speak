import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 弹簧曲线是纯数据契约：tokens.css 是唯一真源，这里只读它，不在 TS 里复制一份数值副本。
// 端点是精确的 0 / 1，否则 transition 收尾那一下会跳；过冲按像素封顶，所以按位移量级分档。
const stylesDir = fileURLToPath(new URL('../src/styles/', import.meta.url))
const tokensCss = readFileSync(join(stylesDir, 'tokens.css'), 'utf8')

const TIERS = [
  { name: 'subtle', overshoot: 0.015, duration: '390ms' },
  { name: 'snappy', overshoot: 0.083, duration: '405ms' },
  { name: 'bouncy', overshoot: 0.233, duration: '520ms' },
]

const MAX_SAMPLES = 40

function springValue(tier: string): string {
  const match = new RegExp(`--motion-spring-${tier}\\s*:\\s*(linear\\([^)]*\\))`).exec(tokensCss)
  assert.ok(match, `tokens.css 里没有 --motion-spring-${tier}`)
  return match[1]
}

function springSamples(tier: string): number[] {
  return springValue(tier)
    .slice('linear('.length, -1)
    .split(',')
    .map((sample) => Number(sample.trim()))
}

function cssFilesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return cssFilesIn(path)
    return entry.name.endsWith('.css') ? [path] : []
  })
}

test('三条弹簧曲线都以 linear() 定义，采样点恰为 40 个', () => {
  for (const tier of TIERS) {
    const samples = springSamples(tier.name)
    assert.equal(samples.length, MAX_SAMPLES, `--motion-spring-${tier.name} 的采样点数`)
    assert.ok(
      samples.every((sample) => Number.isFinite(sample)),
      `--motion-spring-${tier.name} 里有不是数值的采样点`,
    )
  }
})

test('每条曲线的首尾是精确的 0 与 1', () => {
  for (const tier of TIERS) {
    const samples = springSamples(tier.name)
    assert.equal(samples[0], 0, `--motion-spring-${tier.name} 的首值`)
    assert.equal(samples[samples.length - 1], 1, `--motion-spring-${tier.name} 的末值`)
  }
})

test('过冲落在规格的 ±0.5 个百分点内（1.5% / 8.3% / 23.3%）', () => {
  for (const tier of TIERS) {
    const peak = Math.max(...springSamples(tier.name))
    const overshootPercent = (peak - 1) * 100
    const expectedPercent = tier.overshoot * 100
    assert.ok(
      Math.abs(overshootPercent - expectedPercent) <= 0.5,
      `--motion-spring-${tier.name} 过冲 ${overshootPercent.toFixed(2)}%，期望 ${expectedPercent}% ±0.5`,
    )
  }
})

test('曲线不出现负值，峰值也不溃散', () => {
  for (const tier of TIERS) {
    const samples = springSamples(tier.name)
    assert.ok(samples.every((sample) => sample >= 0), `--motion-spring-${tier.name} 出现了负值`)
    assert.ok(Math.max(...samples) <= 1.35, `--motion-spring-${tier.name} 的峰值超过 1.35`)
  }
})

test('弹簧时长与曲线成对定义', () => {
  for (const tier of TIERS) {
    const match = new RegExp(`--motion-dur-spring-${tier.name}\\s*:\\s*([^;]+);`).exec(tokensCss)
    assert.ok(match, `tokens.css 里没有 --motion-dur-spring-${tier.name}`)
    assert.equal(match[1].trim(), tier.duration, `--motion-dur-spring-${tier.name} 的时长`)
  }
})

test('web/src 的样式表里不再有老动效 token，也没有 transition 的 all 简写', () => {
  // --dur\b 顺带盖住 --dur-fast；--motion-dur-spring-* 前面只有单个连字符，不会被误伤。
  const oldToken = /--t-colors|--t-fast|--dur\b|var\(--ease\)/
  const allShorthand = /transition-property:\s*all|transition:\s*all/
  const offenders = cssFilesIn(stylesDir).flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        oldToken.test(line) || allShorthand.test(line)
          ? [`${basename(file)}:${index + 1}: ${line.trim()}`]
          : [],
      ),
  )
  assert.deepEqual(offenders, [])
})
