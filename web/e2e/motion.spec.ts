import { expect, test, type Locator, type Page } from '@playwright/test'

const username = process.env.E2E_USERNAME ?? 'admin'
const password = process.env.E2E_PASSWORD ?? 'admin-password-123'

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

// ── 居中弹层退场（票 03）────────────────────────────────────────────────────
//
// 只断言外部可观察的行为，且只断言状态与最终 DOM，不断言动画帧、不断言时长数值：
//   1. 关闭后元素在过渡期间仍在 DOM 里，过渡结束后才移除（v-if 语义没被 Transition 吃掉）；
//   2. 退场期间立即停止接收点击；
//   3. 五个弹层逐个覆盖，不抽样。
// 唯一读的两个数值（面板透明度、背板 alpha）断言的是"确实有退场"这个事实，
// 而不是某条曲线：半透明只能出现在过渡进行中。

// 平台管理的入口藏在「平台服务器管理 → 平台账号与邀请码」后面，与 smoke.spec.ts 同一路径。
async function openPlatformAccounts(page: Page) {
  await page.locator('button[title="平台服务器管理"]:visible').first().click()
  await expect(page.getByRole('dialog', { name: '平台服务器' })).toBeVisible()
  await page.getByTitle('平台账号与邀请码').click()
  await expect(page.getByRole('dialog', { name: '平台管理' })).toBeVisible()
}

type ModalCase = {
  name: string
  open: (page: Page) => Promise<void>
  // 弹层根节点（.modal-backdrop）。五个弹层里有两对共用同样的类名，用面板内容区分。
  backdrop: (page: Page) => Locator
}

const modalCases: ModalCase[] = [
  {
    name: '用户设置',
    async open(page) {
      await page.getByTitle('用户设置').click()
      await expect(page.getByRole('dialog', { name: '用户设置' })).toBeVisible()
    },
    backdrop: (page) => page.locator('.modal-backdrop', { has: page.locator('.settings-panel') }),
  },
  {
    name: '服务器管理',
    async open(page) {
      const drawerOpen = (await page.locator('.channel-sidebar.mobile-drawer-open').count()) > 0
      const trigger = page.getByTitle('服务器操作')
      if (!drawerOpen && !(await trigger.isVisible())) await page.getByTitle('频道', { exact: true }).click()
      await trigger.click()
      const menu = page.getByRole('menu', { name: /的服务器操作$/ })
      await expect(menu).toBeVisible()
      await menu.getByRole('menuitem', { name: '管理控制台', exact: true }).click()
      await expect(page.getByRole('dialog', { name: '服务器管理' })).toBeVisible()
    },
    backdrop: (page) => page.locator('.modal-backdrop', { has: page.locator('.admin-panel', { hasText: '服务器管理' }) }),
  },
  {
    name: '平台管理',
    async open(page) {
      await openPlatformAccounts(page)
    },
    backdrop: (page) => page.locator('.modal-backdrop', { has: page.locator('.admin-panel', { hasText: '平台管理' }) }),
  },
  {
    name: '平台服务器管理',
    async open(page) {
      await page.locator('button[title="平台服务器管理"]:visible').first().click()
      await expect(page.getByRole('dialog', { name: '平台服务器' })).toBeVisible()
    },
    backdrop: (page) => page.locator('.modal-backdrop', { has: page.locator('.platform-panel') }),
  },
  {
    name: '更新日志',
    async open(page) {
      // 版本号变化时登录后会自动弹出；否则从用户设置里的入口打开。
      if ((await page.getByRole('dialog', { name: '更新日志' }).count()) === 0) {
        await page.getByTitle('用户设置').click()
        const settings = page.getByRole('dialog', { name: '用户设置' })
        await expect(settings).toBeVisible()
        await settings.getByRole('button', { name: '更新日志', exact: true }).click()
      }
      await expect(page.getByRole('dialog', { name: '更新日志' })).toBeVisible()
    },
    backdrop: (page) => page.locator('.modal-backdrop', { has: page.locator('.changelog-panel') }),
  },
]

test.describe('居中弹层退场', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await page.getByLabel('登录名').fill(username)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('heading', { name: '文字聊天', exact: true })).toBeVisible()
    const changelog = page.getByRole('dialog', { name: '更新日志' })
    if (await changelog.isVisible()) await changelog.getByTitle('关闭').click()
    await expect(changelog).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
      .not.toBe('rgba(0, 0, 0, 0)')
    // 起点必须没有任何弹层，否则用例会误判"已经开着"的状态。
    await expect(page.locator('.modal-backdrop')).toHaveCount(0)
  })

  for (const modalCase of modalCases) {
    test(`${modalCase.name}退场期间留在 DOM 且不接点击，结束后移除`, async ({ page }) => {
      await modalCase.open(page)
      const backdrop = modalCase.backdrop(page)
      await expect(backdrop).toHaveCount(1)
      const panel = backdrop.locator('> :is(section, div)')
      // 进场跑完后应停在终态：完全不透明、可接点击。
      await expect.poll(() => panel.evaluate((element) => getComputedStyle(element).opacity)).toBe('1')
      expect(await backdrop.evaluate((element) => getComputedStyle(element).pointerEvents)).not.toBe('none')

      const result = await closeAndSample(page, backdrop)
      const leaving = result.leavingSamples

      expect(result.leaveSeen, '关闭时应进入退场（元素仍在文档里并带退场类）').toBe(true)
      // 退场是一段渐变：过渡期间必须有一帧既不是起点也不是终点。
      expect(
        leaving.some((entry) => entry.panelOpacity > 0.02 && entry.panelOpacity < 0.98),
        '退场期间面板应被淡到中间值，而不是硬切',
      ).toBe(true)
      expect(
        leaving.some((entry) => entry.backdropAlpha < 0.68),
        '退场期间背板应正在变淡',
      ).toBe(true)
      expect(
        leaving.every((entry) => entry.pointerEvents === 'none'),
        '退场一开始根节点就应停止接收点击',
      ).toBe(true)
      expect(result.hitDuringLeave, '退场期间点它原本按钮所在的坐标不应命中这张弹层').toBe(false)
      expect(result.removedAfterLeave, '过渡结束后元素必须从 DOM 移除').toBe(true)
      expect(result.stillGoneLater, '移除后不应重新出现').toBe(true)
      await clearModalProbe(page)
    })
  }
})

type ModalSample = {
  inDocument: boolean
  leaving: boolean
  panelOpacity: number
  backdropAlpha: number
  pointerEvents: string
}

type CloseResult = {
  leaveSeen: boolean
  // 退场期间逐帧采到的状态。断言只看区间里发生了什么，不看具体某帧或某条曲线。
  leavingSamples: ModalSample[]
  hitDuringLeave: boolean
  removedAfterLeave: boolean
  stillGoneLater: boolean
}

// 关闭弹层，并在渲染进程里逐帧记录根节点与面板的计算样式。
// 采样在看到「离开动画开始」或「元素已被移除」后自行停止；不改动组件代码。
async function closeAndSample(page: Page, backdrop: Locator): Promise<CloseResult> {
  const panel = backdrop.locator('> :is(section, div)')
  const closeButton = panel.getByTitle('关闭', { exact: true }).first()
  await expect(closeButton).toBeVisible()
  const box = await closeButton.boundingBox()
  if (!box) throw new Error('关闭按钮没有布局盒')

  // 同一时刻可能有两张弹层在换手（例如「用户设置 → 更新日志」：一张退、一张进），
  // 所以先把本次要观察的根节点打上标记，采样只认这个元素，不按 .modal-backdrop 取第一个。
  await backdrop.evaluate((element) => element.setAttribute('data-motion-probe', ''))

  await page.evaluate(() => {
    // 逐帧采样只在渲染进程里活着，函数也必须定义在这里（不能引用 Node 侧的模块函数）。
    const readAlpha = (color: string): number => {
      const match = /^rgba?\(([^)]*)\)$/.exec(color.trim())
      if (!match) return Number.NaN
      const parts = match[1].split(',').map((part) => Number.parseFloat(part))
      return parts.length === 4 ? parts[3] : 1
    }

    const target = document.querySelector('[data-motion-probe]')
    if (!target) throw new Error('missing [data-motion-probe]')
    const state = window as ModalSamplerWindow
    state.__modalSamples = []
    state.__modalTarget = target
    // 「见过退场态」要粘住：Vue 会在移除前清掉过渡类，最后一帧只看 class 会漏判。
    state.__modalLeaveStarted = false
    const tick = () => {
      const element = target
      const inDocument = element.isConnected
      if (inDocument && element.classList.contains('motion-modal-leave-active')) state.__modalLeaveStarted = true
      if (inDocument) {
        const panelElement = element.querySelector(':scope > :is(section, div)')
        const backdropStyle = getComputedStyle(element)
        const panelStyle = panelElement ? getComputedStyle(panelElement) : null
        state.__modalSamples!.push({
          inDocument,
          leaving: state.__modalLeaveStarted === true,
          panelOpacity: panelStyle ? Number.parseFloat(panelStyle.opacity) : Number.NaN,
          backdropAlpha: readAlpha(backdropStyle.backgroundColor),
          pointerEvents: backdropStyle.pointerEvents,
        })
      } else {
        state.__modalSamples!.push({
          inDocument: false,
          leaving: state.__modalLeaveStarted === true,
          panelOpacity: Number.NaN,
          backdropAlpha: Number.NaN,
          pointerEvents: '',
        })
      }
      if (!inDocument) return
      state.__modalSampler = requestAnimationFrame(tick)
    }
    state.__modalSampler = requestAnimationFrame(tick)
  })

  await closeButton.click()

  // 退场期间点它原本关闭按钮所在的坐标：应当命中不到这张弹层里的任何元素。
  const hitDuringLeave = await page.evaluate(async ({ x, y }: { x: number; y: number }) => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    const element = document.elementFromPoint(x, y)
    if (!element) return false
    // 命中「正在退场的这张弹层」= 它还在挡点击。
    return element.closest('[data-motion-probe]') !== null
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 })

  const sample = await page.evaluate(async () => {
    const state = window as ModalSamplerWindow
    await new Promise((resolve) => setTimeout(resolve, 700))
    if (state.__modalSampler !== undefined) cancelAnimationFrame(state.__modalSampler)
    state.__modalSampler = undefined
    const samples = state.__modalSamples ?? []
    const leaving = samples.filter((entry) => entry.leaving && entry.inDocument)
    return {
      leaveSeen: leaving.length > 0,
      leavingSamples: leaving,
      // 见过退场态之后元素被摘下 = 「过渡结束后才移除」；没停留过就直接没了则不算。
      removedAfterLeave: state.__modalLeaveStarted === true && samples.some((entry) => !entry.inDocument),
      stillGoneLater: !(state.__modalTarget?.isConnected ?? false),
    }
  })

  return { ...sample, hitDuringLeave }
}

// 采样探针只活在测试里；每次用例结束清掉，避免影响后续断言。
async function clearModalProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.querySelectorAll('[data-motion-probe]').forEach((element) => element.removeAttribute('data-motion-probe'))
  })
}

type ModalSamplerWindow = Window & {
  __modalSamples?: ModalSample[]
  __modalSampler?: number
  __modalLeaveStarted?: boolean
  __modalTarget?: Element
}
