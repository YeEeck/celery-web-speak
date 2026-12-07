import { expect, test, type Page } from '@playwright/test'

// 按压反馈属于外部可观察行为：按下时缩放是渐变的，不是瞬跳。
// 这里把断言钉在计算样式上（仓库既有先例：视觉回归断言计算值），
// 不断言具体时长以外的实现细节。九个选择器来自 motion.css 的按压值规则。

const pressableSelectors = [
  '.primary-button',
  '.secondary-button',
  '.danger-button',
  '.icon-button',
  '.send-button',
  '.account-trigger',
  '.transmission-mode-button',
  '.voice-participant-audio-toggle',
  '.voice-participant-volume-value',
] as const

// 票面要求：按压缩放用 snappy 弹簧（405ms + linear(...)），不是线性缓动。
const PRESS_DURATION = '0.405s'

type PressTransition = {
  properties: string[]
  scaleIndex: number
  scaleDuration: string
  scaleTimingFunction: string
}

// 在 body 里注入一个带对应 class 的按钮，读它的计算过渡。
// 页面上未必九个按钮都在场（语音参与者菜单要有人正在说话），注入是计算样式断言的正常做法。
async function readPressTransition(page: Page, className: string, parentClassName?: string): Promise<PressTransition> {
  return page.evaluate(({ className, parentClassName }) => {
    // 顶层逗号切分：cubic-bezier(...) 与 linear(...) 内部的逗号不能切开。
    const splitTopLevel = (value: string): string[] => {
      const parts: string[] = []
      let depth = 0
      let current = ''
      for (const character of value) {
        if (character === '(') depth += 1
        if (character === ')') depth -= 1
        if (character === ',' && depth === 0) {
          parts.push(current.trim())
          current = ''
          continue
        }
        current += character
      }
      if (current.trim()) parts.push(current.trim())
      return parts
    }

    const host = document.createElement('div')
    host.style.cssText = 'position: fixed; left: -9999px; top: 0'
    if (parentClassName) host.className = parentClassName
    const button = document.createElement('button')
    button.className = className
    button.textContent = '按压反馈探针'
    host.append(button)
    document.body.append(host)

    const style = getComputedStyle(button)
    const properties = splitTopLevel(style.transitionProperty)
    const durations = splitTopLevel(style.transitionDuration)
    const timingFunctions = splitTopLevel(style.transitionTimingFunction)
    host.remove()

    const scaleIndex = properties.indexOf('scale')
    return {
      properties,
      scaleIndex,
      scaleDuration: durations[scaleIndex] ?? '',
      scaleTimingFunction: timingFunctions[scaleIndex] ?? '',
    }
  }, { className, parentClassName })
}

test.describe('按钮按压反馈', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    // 应用样式表由模块注入，等到 body 背景色不再是 UA 默认的透明，说明 CSS 已就位。
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
      .not.toBe('rgba(0, 0, 0, 0)')
  })

  for (const selector of pressableSelectors) {
    test(`${selector} 的按压缩放走 snappy 弹簧`, async ({ page }) => {
      const reading = await readPressTransition(page, selector.slice(1))
      expect(reading.properties.join(', '), `${selector} 的过渡属性应包含 scale`).toContain('scale')
      expect(reading.scaleIndex, `${selector} 的 scale 应在 transition-property 里`).toBeGreaterThanOrEqual(0)
      expect(reading.scaleDuration, `${selector} 的 scale 过渡时长应是 405ms`).toBe(PRESS_DURATION)
      expect(reading.scaleTimingFunction.startsWith('linear('), `${selector} 的 scale 缓动应是弹簧曲线`).toBe(true)
    })
  }

  test('更高特异性的 .control-buttons .icon-button.danger 变体不再重置 scale', async ({ page }) => {
    const reading = await readPressTransition(page, 'icon-button danger', 'control-buttons')
    expect(reading.properties.join(', ')).toContain('scale')
    expect(reading.scaleIndex).toBeGreaterThanOrEqual(0)
    expect(reading.scaleDuration).toBe(PRESS_DURATION)
    expect(reading.scaleTimingFunction.startsWith('linear(')).toBe(true)
  })

  test('按下时缩放经过中间值，松开后回弹到原尺寸', async ({ page }) => {
    await page.evaluate(() => {
      const button = document.createElement('button')
      button.id = 'press-probe'
      button.className = 'primary-button'
      button.textContent = '按压探针'
      button.style.cssText = 'position: fixed; left: 24px; top: 160px; z-index: 9999'
      document.body.append(button)
    })
    const box = await page.locator('#press-probe').boundingBox()
    expect(box, '按压探针应已渲染').not.toBeNull()

    await startScaleSampler(page, '#press-probe')
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(500)
    const pressed = await stopScaleSampler(page)

    expect(pressed.length, '应采到足够多的帧').toBeGreaterThan(5)
    expect(pressed.some((value) => value > 0.9805 && value < 0.9985), '按下时缩放应经过中间值；瞬跳会直接落在 0.98').toBe(true)
    expect(pressed[pressed.length - 1], '按住后应停在 0.98').toBeCloseTo(0.98, 3)

    await startScaleSampler(page, '#press-probe')
    await page.mouse.up()
    await page.waitForTimeout(600)
    const released = await stopScaleSampler(page)

    expect(released.some((value) => value > 0.9805 && value < 0.9995), '松开时缩放也应是渐变的').toBe(true)
    expect(released[released.length - 1], '松开后应回到原尺寸').toBeCloseTo(1, 3)
  })

  test('禁用态不提供按压反馈', async ({ page }) => {
    await page.evaluate((selectors: readonly string[]) => {
      selectors.forEach((selector, index) => {
        const button = document.createElement('button')
        button.disabled = true
        button.className = selector.slice(1)
        button.textContent = selector
        button.dataset.pressDisabled = selector
        button.style.cssText = `position: fixed; left: 24px; top: ${160 + index * 44}px; z-index: 9999`
        document.body.append(button)
      })
    }, pressableSelectors)

    for (const selector of pressableSelectors) {
      const probe = page.locator(`[data-press-disabled="${selector}"]`)
      const box = await probe.boundingBox()
      expect(box, `${selector} 应已渲染`).not.toBeNull()
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
      await page.mouse.down()
      await page.waitForTimeout(150)
      const scale = await probe.evaluate((element) => {
        const raw = getComputedStyle(element).scale
        return raw === 'none' ? 1 : Number.parseFloat(raw)
      })
      await page.mouse.up()
      await page.mouse.move(5, 5)
      expect(scale, `禁用态的 ${selector} 不应缩小`).toBeCloseTo(1, 3)
    }
  })
})

type ScaleSamplerWindow = Window & {
  __pressSamples?: number[]
  __pressSampler?: number
}

// 逐帧采样元素的缩放计算值；"none" 视作 1。采样在 pointerdown / pointerup 之前就开始，
// 以免丢掉过渡起始的那几帧。
async function startScaleSampler(page: Page, selector: string): Promise<void> {
  await page.evaluate((selector) => {
    const samplerWindow = window as ScaleSamplerWindow
    const element = document.querySelector(selector)
    if (!element) throw new Error(`missing ${selector}`)
    if (samplerWindow.__pressSampler !== undefined) cancelAnimationFrame(samplerWindow.__pressSampler)
    samplerWindow.__pressSamples = []
    const tick = () => {
      const raw = getComputedStyle(element).scale
      samplerWindow.__pressSamples!.push(raw === 'none' ? 1 : Number.parseFloat(raw))
      samplerWindow.__pressSampler = requestAnimationFrame(tick)
    }
    tick()
  }, selector)
}

async function stopScaleSampler(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const samplerWindow = window as ScaleSamplerWindow
    if (samplerWindow.__pressSampler !== undefined) cancelAnimationFrame(samplerWindow.__pressSampler)
    const samples = samplerWindow.__pressSamples ?? []
    samplerWindow.__pressSampler = undefined
    return samples
  })
}
