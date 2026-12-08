import { expect, test, type BrowserContext, type Locator, type Page, type WebSocketRoute } from '@playwright/test'
import { createGuildMember, deletePlatformUser, firstJoinedGuildID, type TestAccount } from './api-helpers'

// 计算样式的时长是**序列化字符串**，不同构建写法不同：dev server 给 "0.22s"，
// 生产构建（压缩器）给 ".22s"；毫秒写法 "220ms" 同理。比较时长一律先换成毫秒数，
// 别把某一种构建的字符串当契约。
function parseDurationMs(value: string): number {
  const text = value.trim()
  const number = Number.parseFloat(text)
  if (!Number.isFinite(number)) return Number.NaN
  return text.endsWith('ms') ? number : number * 1000
}

// 规格：组件声明语义类别，不自行发明时长与缓动。所以断言「元素的时长 == 页面上的
// token 真值」，而不是「== 某个毫秒数」：只改 token 调参不会红，组件改回硬编码才会红。
async function readDurationTokenMs(page: Page, token: string): Promise<number> {
  const value = await page.evaluate(
    (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim(),
    token,
  )
  return parseDurationMs(value)
}

async function expectDurationEqualsToken(page: Page, actual: string, token: string, message: string): Promise<void> {
  const expected = await readDurationTokenMs(page, token)
  expect(parseDurationMs(actual), message + '（实测 ' + actual + '；' + token + ' = ' + expected + 'ms）').toBeCloseTo(expected, 0)
}

// 读 timing token 的计算真值：把 token 套到一个探针元素上，让浏览器按标准序列化曲线。
async function readTimingTokenValue(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement('div')
    probe.style.transitionTimingFunction = `var(${name})`
    document.body.append(probe)
    const value = getComputedStyle(probe).transitionTimingFunction
    probe.remove()
    return value
  }, token)
}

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

// 票面要求：按压缩放用 snappy 弹簧（linear(...)），不是线性缓动。具体时长取
// --motion-dur-spring-snappy 的页面真值，不在测试里抄一份毫秒数。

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
      await expectDurationEqualsToken(
        page,
        reading.scaleDuration,
        '--motion-dur-spring-snappy',
        `${selector} 的 scale 过渡时长应取共享 token`,
      )
      expect(reading.scaleTimingFunction.startsWith('linear('), `${selector} 的 scale 缓动应是弹簧曲线`).toBe(true)
    })
  }

  test('更高特异性的 .control-buttons .icon-button.danger 变体不再重置 scale', async ({ page }) => {
    const reading = await readPressTransition(page, 'icon-button danger', 'control-buttons')
    expect(reading.properties.join(', ')).toContain('scale')
    expect(reading.scaleIndex).toBeGreaterThanOrEqual(0)
    await expectDurationEqualsToken(page, reading.scaleDuration, '--motion-dur-spring-snappy', 'danger 变体的 scale 时长应取共享 token')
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
      // 透明度 160ms 就结束，而进场位移的弹簧要 405ms；不等到 transform 归零就关闭，
      // 会把还没跑完的进场与退场叠在一起，测到的不是退场本身。
      await expect.poll(() => panel.evaluate((element) => getComputedStyle(element).opacity)).toBe('1')
      await expect.poll(() => panel.evaluate((element) => getComputedStyle(element).transform), { message: '进场位移应已落定（transform: none）' }).toBe('none')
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
      const movingPanel = leaving.filter((entry) => Number.isFinite(entry.panelTranslateY))
      expect(
        movingPanel.some((entry) => Math.abs(entry.panelTranslateY) > 0.2 && Math.abs(entry.panelTranslateY) < 15.5),
        '退场期间面板位移应出现中间值，不能第一帧就跳到 16px 终值',
      ).toBe(true)
      expect(
        movingPanel.some((entry) => entry.panelTransformAnimated),
        '退场期间应存在 transform 的 CSSTransition，而不是只有 opacity',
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
  panelTranslateY: number
  panelTransformAnimated: boolean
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
    // 「见过退场」要粘住：元素被摘下后就再也读不到样式了。判据只看外部可观察的行为——
    // 根节点不再接点击，或面板/背板比进场终态更淡——不读 Vue 的过渡类。
    state.__modalLeaveStarted = false
    // 采样从进场终态开始，第一帧就是静止基线；后续拿它判断「是否已经开始变化」。
    let restingPanelOpacity: number | undefined
    let restingBackdropAlpha: number | undefined
    const tick = () => {
      const element = target
      const inDocument = element.isConnected
      if (!inDocument) {
        state.__modalSamples!.push({
          inDocument: false,
          leaving: state.__modalLeaveStarted === true,
          panelOpacity: Number.NaN,
          panelTranslateY: Number.NaN,
          panelTransformAnimated: false,
          backdropAlpha: Number.NaN,
          pointerEvents: '',
        })
        return
      }
      const panelElement = element.querySelector(':scope > :is(section, div)')
      const backdropStyle = getComputedStyle(element)
      const panelStyle = panelElement ? getComputedStyle(panelElement) : null
      const panelOpacity = panelStyle ? Number.parseFloat(panelStyle.opacity) : Number.NaN
      const panelMatrix = panelStyle
        ? (panelStyle.transform === 'none' ? new DOMMatrix() : new DOMMatrix(panelStyle.transform))
        : null
      const panelTranslateY = panelMatrix ? panelMatrix.m42 : Number.NaN
      const panelTransformAnimated = panelElement
        ? panelElement.getAnimations().some((animation) => (animation as CSSTransition).transitionProperty === 'transform')
        : false
      const backdropAlpha = readAlpha(backdropStyle.backgroundColor)
      const pointerEvents = backdropStyle.pointerEvents
      if (restingPanelOpacity === undefined && Number.isFinite(panelOpacity)) restingPanelOpacity = panelOpacity
      if (restingBackdropAlpha === undefined && Number.isFinite(backdropAlpha)) restingBackdropAlpha = backdropAlpha
      if (
        pointerEvents === 'none'
        || (restingPanelOpacity !== undefined && panelOpacity < restingPanelOpacity - 0.002)
        || (restingBackdropAlpha !== undefined && backdropAlpha < restingBackdropAlpha - 0.002)
      ) {
        state.__modalLeaveStarted = true
      }
      state.__modalSamples!.push({
        inDocument,
        leaving: state.__modalLeaveStarted === true,
        panelOpacity,
        panelTranslateY,
        panelTransformAnimated,
        backdropAlpha,
        pointerEvents,
      })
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

// ── 锚定浮层退场（票 04）────────────────────────────────────────────────────
//
// 这 9 个浮层的根节点原来是 <Teleport>：把 <Transition> 套在「根是 Teleport」的组件外面
// 只会进场、不会退场——关闭时元素同步消失，只留一条容易被忽略的开发警告（A 型）。
// 票 04 把 <Teleport> 提到 AppShell，被包组件退回单一元素根，<Transition> 落在
// Teleport 里面（C 型，与 UserControls 的语音设备/降噪菜单同一形态）。
//
// 断言口径与上一票一致：只断言外部可观察行为——进场结束后能接点击、关闭后元素在退场
// 期间仍在 DOM 且不接点击、过渡结束后才移除；「真的在动」用逐帧采到的计算透明度中间值
// 判定。不断言动画帧序、时长或曲线。

const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
const NON_ELEMENT_ROOT_WARNING = /non-element root node|cannot be animated/

type OverlayFrame = {
  inDocument: boolean
  // 进场/退场真正被淡的是哪个元素：锚定浮层淡根节点本身，弹层式浮层淡里面的面板。
  // 取两者更小的计算透明度，两类浮层就共用同一个「正在淡」判据。
  fade: number
  // 退场时正在做 transform 过渡的那个元素（根或直属面板）的纵向位移与动画证据。
  translateY: number
  transformAnimated: boolean
  pointerEvents: string
}

type OverlayTrace = { frames: OverlayFrame[], closeMark: number }

type OverlaySamplerWindow = Window & {
  __overlayFrames?: OverlayFrame[]
  __overlaySampler?: number
  __overlayCloseMark?: number
}

type OverlayCase = {
  name: string
  selector: string
  // 退场位移的终值：popover 8px，modal 面板 16px。用来断言「有中间值」而不是第一帧就到位。
  exitTranslateY: number
  open: (page: Page) => Promise<void>
  close: (page: Page) => Promise<void>
}

function collectConsole(page: Page): string[] {
  const messages: string[] = []
  page.on('console', (message) => messages.push(message.text()))
  return messages
}

function nonElementRootWarnings(messages: string[]): string[] {
  return messages.filter((text) => NON_ELEMENT_ROOT_WARNING.test(text))
}

async function loginMotionShell(page: Page, account: { username: string, password: string } = { username, password }) {
  await page.goto(baseURL)
  await page.getByLabel('登录名').fill(account.username)
  await page.getByLabel('密码').fill(account.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('heading', { name: '文字聊天', exact: true })).toBeVisible()
  const changelog = page.getByRole('dialog', { name: '更新日志' })
  if (await changelog.isVisible()) await changelog.getByTitle('关闭').click()
  await expect(changelog).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
}

async function readOverlayState(page: Page, selector: string): Promise<string> {
  return page.evaluate((selector) => {
    const root = document.querySelector(selector)
    if (!root) return 'missing'
    const child = root.firstElementChild
    const fade = Math.min(
      Number.parseFloat(getComputedStyle(root).opacity),
      child ? Number.parseFloat(getComputedStyle(child).opacity) : 1,
    )
    return `${getComputedStyle(root).pointerEvents}|${fade.toFixed(3)}`
  }, selector)
}

async function expectOverlayReady(page: Page, selector: string, name: string) {
  await expect(page.locator(selector)).toBeVisible()
  await expect.poll(() => readOverlayState(page, selector), { message: `${name} 进场应停在终态（不透明且可接点击）` }).toBe('auto|1.000')
  // 票 07 起进场位移带 snappy 弹簧（405ms），透明度只要 160ms——只等透明度就会在
  // 「还在落定」的那 1px 里读几何。这里等到 transform 归零再交给后面的坐标断言。
  await expect.poll(() => readOverlayTransform(page, selector), { message: `${name} 进场位移应已落定（transform: none）` }).toBe('none|none')
}

// 根节点与被动画的直属子节点（弹层式浮层淡/动的是里面的面板）都读一次 transform。
async function readOverlayTransform(page: Page, selector: string): Promise<string> {
  return page.evaluate((selector) => {
    const root = document.querySelector(selector)
    if (!root) return 'missing|missing'
    const child = root.firstElementChild
    return `${getComputedStyle(root).transform}|${child ? getComputedStyle(child).transform : 'none'}`
  }, selector)
}

async function hitTestInside(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((selector) => {
    const root = document.querySelector(selector)
    if (!root) return false
    const box = root.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return hit !== null && root.contains(hit)
  }, selector)
}

// 在渲染进程里逐帧采样：从浮层第一次出现（还没打开就能开始等）一直采到它被移除。
// 采样探针只活在测试里，函数必须定义在 page.evaluate 内部。
async function startOverlayWatcher(page: Page, selector: string): Promise<void> {
  await page.evaluate((selector) => {
    const state = window as OverlaySamplerWindow
    if (state.__overlaySampler !== undefined) cancelAnimationFrame(state.__overlaySampler)
    state.__overlayFrames = []
    state.__overlayCloseMark = -1
    let target: Element | null = null
    const readOpacity = (element: Element): number => Number.parseFloat(getComputedStyle(element).opacity)
    const tick = () => {
      const frames = state.__overlayFrames!
      if (target === null) {
        const found = document.querySelector(selector)
        if (found) {
          target = found
          target.setAttribute('data-motion-probe', '')
        }
      }
      if (target !== null) {
        if (target.isConnected) {
          const child = target.firstElementChild
          const candidates = child ? [target, child] : [target]
          const transformElement = candidates.find((element) => {
            const style = getComputedStyle(element)
            return style.transitionProperty.split(',').map((property) => property.trim()).includes('transform')
          }) ?? target
          const transformStyle = getComputedStyle(transformElement)
          const matrix = transformStyle.transform === 'none' ? new DOMMatrix() : new DOMMatrix(transformStyle.transform)
          frames.push({
            inDocument: true,
            fade: Math.min(readOpacity(target), child ? readOpacity(child) : 1),
            translateY: matrix.m42,
            transformAnimated: transformElement.getAnimations().some((animation) => (animation as CSSTransition).transitionProperty === 'transform'),
            pointerEvents: getComputedStyle(target).pointerEvents,
          })
        } else {
          frames.push({ inDocument: false, fade: Number.NaN, translateY: Number.NaN, transformAnimated: false, pointerEvents: '' })
        }
      }
      state.__overlaySampler = requestAnimationFrame(tick)
    }
    tick()
  }, selector)
}

async function markOverlayClose(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as OverlaySamplerWindow
    state.__overlayCloseMark = state.__overlayFrames?.length ?? 0
  })
}

async function stopOverlayWatcher(page: Page): Promise<OverlayTrace> {
  return page.evaluate(() => {
    const state = window as OverlaySamplerWindow
    if (state.__overlaySampler !== undefined) cancelAnimationFrame(state.__overlaySampler)
    state.__overlaySampler = undefined
    document.querySelectorAll('[data-motion-probe]').forEach((element) => element.removeAttribute('data-motion-probe'))
    return { frames: state.__overlayFrames ?? [], closeMark: state.__overlayCloseMark ?? -1 }
  })
}

async function runOverlayCase(page: Page, overlayCase: OverlayCase): Promise<void> {
  await startOverlayWatcher(page, overlayCase.selector)
  await overlayCase.open(page)
  await expectOverlayReady(page, overlayCase.selector, overlayCase.name)

  // Teleport 上提到 AppShell 之后，DOM 落点必须还在 body 下（组件内部不再自己搬）。
  expect(
    await page.evaluate((selector) => document.querySelector(selector)?.parentElement?.tagName ?? '', overlayCase.selector),
    `${overlayCase.name} 仍应挂在 body 下`,
  ).toBe('BODY')

  // 进场结束后可点击：浮层中心点命中的元素必须落在浮层内部。
  expect(await hitTestInside(page, overlayCase.selector), `${overlayCase.name} 进场结束后应能接点击`).toBe(true)
  const box = await page.locator(overlayCase.selector).boundingBox()
  if (!box) throw new Error(`${overlayCase.name} 没有布局盒`)

  await markOverlayClose(page)
  await overlayCase.close(page)

  // 退场期间点它自己原本所在的位置：不应再命中这张浮层。
  const hitDuringLeave = await page.evaluate(async ({ x, y }: { x: number, y: number }) => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    const element = document.elementFromPoint(x, y)
    return element !== null && element.closest('[data-motion-probe]') !== null
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 })

  await page.waitForTimeout(700)
  const trace = await stopOverlayWatcher(page)
  expect(hitDuringLeave, `${overlayCase.name} 退场期间不应再收到点击`).toBe(false)

  const entering = trace.frames.slice(0, Math.max(trace.closeMark, 0)).filter((frame) => frame.inDocument)
  expect(entering.length, `${overlayCase.name} 应采到进场帧`).toBeGreaterThan(2)
  expect(
    entering.some((frame) => frame.fade > 0.02 && frame.fade < 0.98),
    `${overlayCase.name} 进场应经过中间透明度，而不是同步出现`,
  ).toBe(true)
  expect(entering[entering.length - 1].fade, `${overlayCase.name} 进场应停在完全不透明`).toBeCloseTo(1, 2)

  const afterClose = trace.frames.slice(Math.max(trace.closeMark, 0))
  const leaveStart = afterClose.findIndex((frame) => frame.inDocument && (frame.pointerEvents === 'none' || frame.fade < 0.999))
  expect(leaveStart, `${overlayCase.name} 关闭后应进入退场，元素仍在文档里`).toBeGreaterThanOrEqual(0)
  const leaving = afterClose.slice(leaveStart).filter((frame) => frame.inDocument)
  expect(leaving.length, `${overlayCase.name} 退场应跨越多帧，元素不能同步消失`).toBeGreaterThan(1)
  expect(leaving.every((frame) => frame.pointerEvents === 'none'), `${overlayCase.name} 退场一开始就应停止接收点击`).toBe(true)
  expect(
    leaving.some((frame) => frame.fade > 0.02 && frame.fade < 0.98),
    `${overlayCase.name} 退场期间应真的在变淡`,
  ).toBe(true)
  const moving = leaving.filter((frame) => Number.isFinite(frame.translateY))
  expect(
    moving.some((frame) => Math.abs(frame.translateY) > 0.2 && Math.abs(frame.translateY) < overlayCase.exitTranslateY - 0.05),
    `${overlayCase.name} 退场期间位移应出现中间值，不能第一帧就跳到终值`,
  ).toBe(true)
  expect(
    moving.some((frame) => frame.transformAnimated),
    `${overlayCase.name} 退场期间应存在 transform 的 CSSTransition`,
  ).toBe(true)
  const removedAt = afterClose.findIndex((frame) => !frame.inDocument)
  expect(removedAt, `${overlayCase.name} 过渡结束后元素才从 DOM 移除`).toBeGreaterThan(leaveStart)
  expect(afterClose[afterClose.length - 1].inDocument, `${overlayCase.name} 移除后不应重新出现`).toBe(false)
  await expect(page.locator(overlayCase.selector)).toHaveCount(0)
}

// 个人资料卡与通话浮层都需要一个「不是自己」的同服成员：用平台 API 造一个，
// 用例结束删掉（与 poke.spec / call.spec 同一路径）。
const motionMember: { account: TestAccount, userId: number, guildId: number } = {
  account: { username: '', displayName: '', password: 'motion-member-password' },
  userId: 0,
  guildId: 0,
}

const overlayCases: OverlayCase[] = [
  {
    name: '账户菜单',
    selector: '#account-menu',
    exitTranslateY: 8,
    async open(page) {
      await page.getByTitle('用户账户').click()
    },
    async close(page) {
      await page.getByTitle('用户账户').click()
    },
  },
  {
    name: '服务器操作菜单',
    selector: '.guild-action-menu',
    exitTranslateY: 8,
    async open(page) {
      await page.getByTitle('服务器操作').click()
    },
    async close(page) {
      await page.getByTitle('服务器操作').click()
    },
  },
  {
    name: '频道操作菜单',
    selector: '.channel-action-menu',
    exitTranslateY: 8,
    async open(page) {
      await page.locator('.channel-scroll > .channel-row').first().click({ button: 'right' })
    },
    async close(page) {
      await page.keyboard.press('Escape')
    },
  },
  {
    name: '消息操作菜单',
    selector: '.message-action-menu',
    exitTranslateY: 8,
    async open(page) {
      const row = page.locator('.message-row').last()
      // 先滚到可见再右键：滚动本身会触发菜单的「视口变化即关闭」，不能和真正的打开叠在一起。
      await row.scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
      await row.click({ button: 'right' })
    },
    async close(page) {
      await page.keyboard.press('Escape')
    },
  },
  {
    name: '个人信息卡片',
    selector: '.profile-card',
    exitTranslateY: 8,
    async open(page) {
      // 这一条验的是 motion-popover 那条 CSS 退场路径的机制（留在 DOM、不接点击、
      // 结束后才移除）。支持视图转场的浏览器上，资料卡的开合已经由视图转场接管，
      // 节点在更新回调里就摘掉了——那条路径由本节后面的「共享元素转场」用例覆盖。
      // 所以这里先把 API 摘掉，让这条用例固定测退化路径（判据是「操作时现取」，
      // 运行时删除与初始化时删除等价）。类名与行为断言一个字都不用改。
      await page.evaluate(() => {
        delete (Document.prototype as Document & { startViewTransition?: unknown }).startViewTransition
      })
      const row = page.locator('.member-row', { hasText: motionMember.account.displayName }).first()
      // 先滚到可见再点：成员行可能在视口外，点击会先滚动，而滚动会触发卡片的
      // 「视口变化即关闭」，把刚打开的卡片立刻收掉。滚动必须与真正的打开分开。
      await row.scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
      await row.click()
    },
    async close(page) {
      // 卡片没有焦点陷阱，关闭靠「点到自己外面」。
      await page.locator('.channel-title').click()
    },
  },
  {
    name: '退出登录弹层',
    selector: '.logout-backdrop',
    exitTranslateY: 16,
    async open(page) {
      await page.getByTitle('用户账户').click()
      await page.getByRole('menu', { name: '用户账户操作' }).getByRole('menuitem', { name: '退出登录', exact: true }).click()
    },
    async close(page) {
      await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
    },
  },
  {
    name: '通话浮层',
    selector: '.call-overlay-backdrop',
    exitTranslateY: 16,
    async open(page) {
      // 通话信令走 HTTP + WS；这里只截 HTTP 发起与取消两条，让浮层进入「呼出中」并停在那里。
      await page.route('**/api/calls', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ callId: 'motion-call', state: 'ringing' }),
      }))
      await page.route('**/api/calls/*/cancel', (route) => route.fulfill({ status: 204 }))
      const card = page.getByRole('dialog', { name: `${motionMember.account.displayName}的个人信息卡片` })
      // 与「个人信息卡片」同理：先滚到可见，避免点击引起的滚动把卡片关掉。
      const memberRow = page.locator('.member-row', { hasText: motionMember.account.displayName }).first()
      await memberRow.scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
      await memberRow.click()
      await expect(card).toBeVisible()
      await card.getByRole('button', { name: '语音通话' }).click()
    },
    async close(page) {
      await page.getByRole('dialog', { name: '通话浮层' }).getByRole('button', { name: '取消' }).click()
    },
  },
]

const leaveGuildCase: OverlayCase = {
  name: '离开服务器弹层',
  selector: '.leave-guild-backdrop',
  exitTranslateY: 16,
  async open(page) {
    await page.getByTitle('服务器操作').click()
    await page.getByRole('menu', { name: /的服务器操作$/ }).getByRole('menuitem', { name: '离开服务器', exact: true }).click()
  },
  async close(page) {
    await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  },
}

test.describe('锚定浮层退场', () => {
  test.beforeAll(async ({ request }, testInfo) => {
    if (testInfo.project.name.startsWith('android')) return
    await request.post('/api/auth/login', { data: { username, password } })
    motionMember.guildId = await firstJoinedGuildID(request)
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`
    motionMember.account.username = `motion_member_${suffix}`
    motionMember.account.displayName = `动效成员${suffix.slice(-6)}`
    motionMember.userId = (await createGuildMember(request, motionMember.guildId, motionMember.account)).id
  })

  test.afterAll(async ({ request }) => {
    if (motionMember.userId === 0) return
    await deletePlatformUser(request, motionMember.userId, motionMember.account.username)
  })

  let consoleMessages: string[] = []
  let pageErrors: string[] = []

  test.beforeEach(async ({ page }) => {
    consoleMessages = collectConsole(page)
    pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await loginMotionShell(page)
  })

  for (const overlayCase of overlayCases) {
    test(`${overlayCase.name}退场期间留在 DOM 且不接点击，结束后移除`, async ({ page, isMobile }) => {
      test.skip(isMobile, '这些入口只在桌面布局上可达')
      await runOverlayCase(page, overlayCase)
      expect(nonElementRootWarnings(consoleMessages), `${overlayCase.name} 不应出现「根节点无法动画」类警告`).toEqual([])
      expect(pageErrors, `${overlayCase.name} 不应抛出运行时错误`).toEqual([])
    })
  }

  test('离开服务器弹层退场期间留在 DOM 且不接点击，结束后移除', async ({ browser, isMobile }) => {
    test.skip(isMobile, '服务器操作菜单在桌面布局的服务器栏')
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const memberPage = await context.newPage()
    const messages = collectConsole(memberPage)
    const errors: string[] = []
    memberPage.on('pageerror', (error) => errors.push(error.message))
    try {
      await loginMotionShell(memberPage, motionMember.account)
      await runOverlayCase(memberPage, leaveGuildCase)
      expect(nonElementRootWarnings(messages), '离开服务器弹层不应出现「根节点无法动画」类警告').toEqual([])
      expect(errors, '离开服务器弹层不应抛出运行时错误').toEqual([])
    } finally {
      await context.close()
    }
  })

  test('语音参与者操作菜单退场期间留在 DOM 且不接点击，结束后移除', async ({ browser, isMobile }) => {
    // 这个菜单的入口要求「对方与我同在一个语音频道里」，必须有两条真实 LiveKit 会话，
    // 因此与会话语音用例共用同一道门槛；置 E2E_LIVEKIT=1 时它真的会跑。
    test.skip(isMobile, '语音参与者菜单只覆盖桌面端布局')
    test.skip(process.env.E2E_LIVEKIT !== '1', '需要已运行的 LiveKit Compose 环境（与 voice.spec 同一门槛）')

    const sessions: Array<{ context: BrowserContext, page: Page }> = []
    try {
      for (const account of [{ username, password }, motionMember.account]) {
        const context = await browser.newContext({ permissions: ['microphone'] })
        await context.grantPermissions(['microphone'], { origin: baseURL })
        const page = await context.newPage()
        sessions.push({ context, page })
        await loginMotionShell(page, account)
        await page.getByRole('button', { name: /^语音频道/ }).click()
        await page.getByText('语音已连接', { exact: true }).waitFor({ timeout: 20_000 })
      }

      const adminPage = sessions[0].page
      const memberRow = adminPage.locator('.voice-member').filter({ hasText: motionMember.account.displayName })
      await expect(memberRow).toBeVisible({ timeout: 20_000 })

      const messages = collectConsole(adminPage)
      const errors: string[] = []
      adminPage.on('pageerror', (error) => errors.push(error.message))
      await runOverlayCase(adminPage, {
        name: '语音参与者操作菜单',
        selector: '.voice-participant-action-menu',
        async open(page) {
          await page.locator('.voice-member', { hasText: motionMember.account.displayName }).locator('.voice-member-main').click({ button: 'right' })
        },
        async close(page) {
          await page.keyboard.press('Escape')
        },
      })
      expect(nonElementRootWarnings(messages), '语音参与者菜单不应出现「根节点无法动画」类警告').toEqual([])
      expect(errors, '语音参与者菜单不应抛出运行时错误').toEqual([])
    } finally {
      await Promise.allSettled(sessions.map(({ context }) => context.close()))
    }
  })

  test('三个锚定菜单仍按触发点定位（Teleport 上提没有挪动坐标基准）', async ({ page, isMobile }) => {
    test.skip(isMobile, '这些入口只在桌面布局上可达')

    const readBox = (selector: string) => page.evaluate((selector) => {
      const element = document.querySelector(selector)
      if (!element) throw new Error('missing ' + selector)
      const box = element.getBoundingClientRect()
      return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, parent: element.parentElement?.tagName ?? '' }
    }, selector)

    // 账户菜单：挂在头像上方，左边缘比触发点内缩 8px，底边距触发点顶部 8px。
    await page.getByTitle('用户账户').click()
    await expectOverlayReady(page, '#account-menu', '账户菜单')
    const accountMenu = await readBox('#account-menu')
    const accountTrigger = await readBox('.account-trigger')
    expect(accountMenu.parent, '浮层仍然挂在 body 下').toBe('BODY')
    expect(Math.abs(accountMenu.bottom - (accountTrigger.top - 8))).toBeLessThanOrEqual(1)
    expect(Math.abs(accountMenu.left - (accountTrigger.left + 8))).toBeLessThanOrEqual(1)
    await page.getByTitle('用户账户').click()
    await expect(page.locator('#account-menu')).toHaveCount(0)

    // 服务器操作菜单：右边缘对齐触发点右边缘，上边缘压在触发点下方 4px。
    await page.getByTitle('服务器操作').click()
    await expectOverlayReady(page, '.guild-action-menu', '服务器操作菜单')
    const guildMenu = await readBox('.guild-action-menu')
    const guildTrigger = await readBox('.guild-actions-trigger')
    expect(guildMenu.parent).toBe('BODY')
    expect(Math.abs(guildMenu.right - guildTrigger.right)).toBeLessThanOrEqual(1)
    expect(Math.abs(guildMenu.top - (guildTrigger.bottom + 4))).toBeLessThanOrEqual(1)
    await page.getByTitle('服务器操作').click()
    await expect(page.locator('.guild-action-menu')).toHaveCount(0)

    // 频道操作菜单：左上角就是右键点击的位置。
    const channelRow = page.locator('.channel-scroll > .channel-row').first()
    const rowBox = await channelRow.boundingBox()
    if (!rowBox) throw new Error('频道行没有布局盒')
    await page.mouse.click(rowBox.x + 20, rowBox.y + 20, { button: 'right' })
    await expectOverlayReady(page, '.channel-action-menu', '频道操作菜单')
    const channelMenu = await readBox('.channel-action-menu')
    expect(channelMenu.parent).toBe('BODY')
    expect(Math.abs(channelMenu.left - (rowBox.x + 20))).toBeLessThanOrEqual(1)
    expect(Math.abs(channelMenu.top - (rowBox.y + 20))).toBeLessThanOrEqual(1)
  })

  test('快速连开连关十次不崩，只呈现最新状态', async ({ page, isMobile }) => {
    test.skip(isMobile, '账户菜单入口只在桌面布局的账户按钮上')
    const trigger = page.getByTitle('用户账户')
    for (let index = 0; index < 10; index += 1) {
      await trigger.click()
      await page.waitForTimeout(30)
    }
    // 偶数次切换回到关闭：最后一定要清干净，不能留下排队播放的退场实例。
    await expect(page.locator('#account-menu')).toHaveCount(0, { timeout: 3_000 })
    await trigger.click()
    await expect(page.locator('#account-menu')).toHaveCount(1)
    await expect.poll(() => readOverlayState(page, '#account-menu')).toBe('auto|1.000')
    await trigger.click()
    await expect(page.locator('#account-menu')).toHaveCount(0, { timeout: 3_000 })
    await page.waitForTimeout(300)
    await expect(page.locator('#account-menu')).toHaveCount(0)
    expect(nonElementRootWarnings(consoleMessages), '快速连开连关不应出现「根节点无法动画」类警告').toEqual([])
    expect(pageErrors, '快速连开连关不应抛出运行时错误').toEqual([])
  })

  test('控制台采集本身能收到「根节点无法动画」类警告（自检，证伪用）', async ({ page }) => {
    // 这条是上面 9 条用例的证伪装置：证明 console 采集与判定真正接得上。
    // 它主动打一条与 Vue 开发警告同形的消息，用来排除「没有警告」其实只是没人监听。
    await page.evaluate(() => {
      console.warn('Component inside <Transition> renders non-element root node that cannot be animated.')
    })
    await expect.poll(() => nonElementRootWarnings(consoleMessages).length).toBe(1)
  })
})

// ── Toast 与戳一下栈（票 05）────────────────────────────────────────────────
//
// 两个栈原来是普通 v-for：新的一条插进来时相邻项直接跳位，消失时硬切。票 05 换成
// <TransitionGroup name="motion-toast">——增删走 motion.css 里已写好却零引用的
// .motion-toast-enter/leave，其余项的归位走 .motion-toast-move（FLIP），离场项先脱流再淡出。
// 展示顺序改成最新在最上面：新的一条插进来时旧的那条才有「往下让位」这件事可做。
//
// 断言口径与 03/04 一致：逐帧采样计算样式，只断言外部可观察行为——位置怎么变、有没有重叠、
// 退场期间接不接点击、过渡后是否移除；不断言动画帧序或时长数值。
// Toast 走「频道右键菜单 → 复制频道名称」这条现成路径（smoke.spec 已覆盖它），不为测试加钩子。

type ToastFrameItem = {
  // 用例给某条打的标记；没打标记的是空串。
  tag: string
  top: number
  bottom: number
  // 退场项脱流后是 absolute，其余一直是 relative。
  position: string
  pointerEvents: string
  opacity: number
  // 正在退场：离场项已脱流（position: absolute），剩余项保持 relative。
  // 这是「让出那一格」的外部证据，不读 Vue 的过渡类。
  leaving: boolean
}

type ToastSamplerWindow = Window & {
  __toastFrames?: ToastFrameItem[][]
  __toastSampler?: number
  __toastHoverMark?: number
}

// 在渲染进程里逐帧记录栈里每条 Toast 的盒子与计算样式。按 DOM 里的实际元素取，
// 所以「被摘掉了」自然表现为这一帧里不再出现。
async function startToastSampler(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as ToastSamplerWindow
    if (state.__toastSampler !== undefined) cancelAnimationFrame(state.__toastSampler)
    state.__toastFrames = []
    state.__toastHoverMark = -1
    const tick = () => {
      state.__toastFrames!.push(Array.from(document.querySelectorAll('.action-toast')).map((element) => {
        const box = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return {
          tag: element.getAttribute('data-toast-probe') ?? '',
          top: box.top,
          bottom: box.bottom,
          position: style.position,
          pointerEvents: style.pointerEvents,
          opacity: Number.parseFloat(style.opacity),
          leaving: style.position === 'absolute',
        }
      }))
      state.__toastSampler = requestAnimationFrame(tick)
    }
    tick()
  })
}

async function stopToastSampler(page: Page): Promise<ToastFrameItem[][]> {
  return page.evaluate(() => {
    const state = window as ToastSamplerWindow
    if (state.__toastSampler !== undefined) cancelAnimationFrame(state.__toastSampler)
    state.__toastSampler = undefined
    return state.__toastFrames ?? []
  })
}

function toastTrace(frames: ToastFrameItem[][], tag: string): ToastFrameItem[] {
  return frames.flatMap((frame) => frame.filter((item) => item.tag === tag))
}

async function tagToasts(page: Page, tags: string[]): Promise<void> {
  await page.evaluate((values) => {
    document.querySelectorAll('.action-toast').forEach((element, index) => {
      const tag = values[index]
      if (tag) element.setAttribute('data-toast-probe', tag)
    })
  }, tags)
}

async function readToastBoxes(page: Page): Promise<Array<{ tag: string, top: number, bottom: number }>> {
  return page.evaluate(() => Array.from(document.querySelectorAll('.action-toast')).map((element) => {
    const box = element.getBoundingClientRect()
    return { tag: element.getAttribute('data-toast-probe') ?? '', top: box.top, bottom: box.bottom }
  }))
}

// 进场跑完 = 每条的计算透明度停在 1 **且** 位移与缩放已归零（transform: none）。
// 票 07 起进场带 snappy 弹簧：透明度 160ms 就到位，transform 要到 405ms 才落定，
// 只等透明度会把「还在落定」的一帧当成终态读走（位置断言就会差 1px）。
async function expectToastsSettled(page: Page, count: number): Promise<void> {
  await expect(page.locator('.action-toast')).toHaveCount(count)
  await expect.poll(() => page.evaluate(() => Array.from(document.querySelectorAll('.action-toast'))
    .map((element) => {
      const style = getComputedStyle(element)
      return Number.parseFloat(style.opacity).toFixed(3) + '|' + style.transform
    })
    .join(','))).toBe(Array.from({ length: count }, () => '1.000|none').join(','))
}

type PokeFrameItem = {
  top: number
  opacity: number
  position: string
  pointerEvents: string
  leaving: boolean
}

type PokeSamplerWindow = Window & {
  __pokeFrames?: PokeFrameItem[][]
  __pokeSampler?: number
}

// 戳一下栈的逐帧采样：与 Toast 同一口径，只记盒子和计算样式。
async function startPokeSampler(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as PokeSamplerWindow
    if (state.__pokeSampler !== undefined) cancelAnimationFrame(state.__pokeSampler)
    state.__pokeFrames = []
    const tick = () => {
      state.__pokeFrames!.push(Array.from(document.querySelectorAll('.poke-prompt')).map((element) => {
        const style = getComputedStyle(element)
        return {
          top: element.getBoundingClientRect().top,
          opacity: Number.parseFloat(style.opacity),
          position: style.position,
          pointerEvents: style.pointerEvents,
          leaving: style.position === 'absolute',
        }
      }))
      state.__pokeSampler = requestAnimationFrame(tick)
    }
    tick()
  })
}

async function stopPokeSampler(page: Page): Promise<PokeFrameItem[][]> {
  return page.evaluate(() => {
    const state = window as PokeSamplerWindow
    if (state.__pokeSampler !== undefined) cancelAnimationFrame(state.__pokeSampler)
    state.__pokeSampler = undefined
    return state.__pokeFrames ?? []
  })
}

// 走键盘触发「复制频道名称」：Shift+F10 打开频道菜单后第一项已聚焦，回车即可。
// 比鼠标路径快一个数量级（不用等浮层的稳定判定），三条 Toast 才来得及在 2 秒生命期内摆好。
async function showCopyToast(page: Page): Promise<void> {
  const row = page.locator('.channel-scroll > .channel-row').first()
  await row.scrollIntoViewIfNeeded()
  const menu = page.getByRole('menu', { name: /的频道操作/ })
  // 上一轮那张浮层退场干净再开下一轮，否则命中的是两张菜单。
  await expect(menu).toHaveCount(0)
  await row.focus()
  await page.keyboard.press('Shift+F10')
  const copy = menu.getByRole('menuitem', { name: '复制频道名称', exact: true })
  await expect(copy).toBeVisible()
  await expect.poll(() => copy.evaluate((element) => element === document.activeElement)).toBe(true)
  await page.keyboard.press('Enter')
  await expect(menu).toHaveCount(0)
}

test.describe('Toast 与戳一下栈', () => {
  test.beforeEach(async ({ page }) => {
    // 复制成功才是一次 success Toast（2 秒），退场用例的时间窗口是按它算的。
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
    await loginMotionShell(page)
    await expect(page.locator('.action-toast')).toHaveCount(0)
  })

  test('第二条 Toast 出现时第一条被推开，而且是逐帧挪过去的（move 生效）', async ({ page, isMobile }) => {
    test.skip(isMobile, '频道右键菜单只在桌面布局可达')

    await showCopyToast(page)
    await expectToastsSettled(page, 1)
    await tagToasts(page, ['first'])
    const before = (await readToastBoxes(page))[0]

    await startToastSampler(page)
    await showCopyToast(page)
    await expect(page.locator('.action-toast')).toHaveCount(2)
    await page.waitForTimeout(400)
    const frames = await stopToastSampler(page)

    const after = await readToastBoxes(page)
    const moved = after.find((item) => item.tag === 'first')
    expect(moved, '第一条应还是同一个 DOM 节点（不是重挂载）').toBeDefined()
    // 硬验收：第二条出现后，第一条的位置必须真的变了。
    expect(moved!.top, '第一条应被新的一条推开').toBeGreaterThan(before.top + 8)
    // 让出的正好是一格：它自己的高度 + 栈的 8px 间距。
    const rowHeight = before.bottom - before.top
    expect(Math.abs(moved!.top - (before.top + rowHeight + 8)), '第一条应正好让出一格').toBeLessThanOrEqual(1)
    const newest = after.find((item) => item.tag === '')
    expect(newest, '新的一条应占住栈顶').toBeDefined()
    expect(Math.abs(newest!.top - before.top), '新的一条应占住第一条原来的位置').toBeLessThanOrEqual(1)

    const trace = toastTrace(frames, 'first')
    expect(trace.length, '应采到第一条的逐帧位置').toBeGreaterThan(3)
    const gradual = trace.filter((item) => item.top > before.top + 1 && item.top < moved!.top - 1)
    expect(gradual.length, '第一条应逐帧挪到新位置，而不是一帧跳过去').toBeGreaterThan(0)
  })

  test('连点关闭多条 Toast：离场项脱流淡出，剩余项逐帧收拢且互不重叠', async ({ page, isMobile }) => {
    test.skip(isMobile, '频道右键菜单只在桌面布局可达')

    for (let index = 0; index < 3; index += 1) await showCopyToast(page)
    await expectToastsSettled(page, 3)
    await tagToasts(page, ['first', 'second', 'third'])
    // success Toast 只活 2 秒，而票 07 给进场加了 405ms 的弹簧尾巴（透明度 160ms 就到位，
    // 位移要到 405ms 才落定）。三条挤在 2 秒窗口里，最旧那条会在终态断言前自然到期。
    // 这里用产品自己的「悬停暂停计时」把三条的计时都按停（同一个 mouseenter 处理器），
    // 让这条用例只关心「离场与收拢」这件事，不再和 2 秒的生命期赛跑。
    await page.evaluate(() => {
      for (const element of Array.from(document.querySelectorAll('.action-toast'))) {
        element.dispatchEvent(new MouseEvent('mouseenter'))
      }
    })
    const before = await readToastBoxes(page)
    expect(before.map((item) => item.tag)).toEqual(['first', 'second', 'third'])

    await startToastSampler(page)
    // 连点两条：先关中间那条（它下面还有一条，脱流后最容易跳位），再关剩下那条。
    // 每次等待 250ms 而不是 400ms：退场与归位都只要 120/160ms，而 success Toast 只活 2 秒——
    // 票 07 给进场加了 405ms 的弹簧尾巴，等太久会让「最旧那条」在终态断言前自然到期
    // （实测只差一两百毫秒）。
    await page.locator('[data-toast-probe="second"] .action-toast-close').click()
    await page.waitForTimeout(250)
    await page.locator('[data-toast-probe="first"] .action-toast-close').click()
    await page.waitForTimeout(250)
    const frames = await stopToastSampler(page)

    // 离场项：脱流 + 不接点击（motion.css 的 .motion-toast-leave-active）。
    const leaving = frames.flatMap((frame) => frame.filter((item) => item.leaving))
    expect(leaving.length, '关闭时应采到退场帧').toBeGreaterThan(0)
    expect(leaving.every((item) => item.position === 'absolute'), '退场项应脱流（position: absolute）').toBe(true)
    expect(leaving.every((item) => item.pointerEvents === 'none'), '退场项应停止接收点击').toBe(true)

    // 剩余项两两不重叠：逐帧查，不只看终态。
    const overlapping = frames.filter((frame) => {
      const remaining = frame.filter((item) => !item.leaving)
      for (let first = 0; first < remaining.length; first += 1) {
        for (let second = first + 1; second < remaining.length; second += 1) {
          if (remaining[first].bottom > remaining[second].top + 1) return true
        }
      }
      return false
    })
    expect(overlapping.length, '剩余项在任何一帧都不应重叠').toBe(0)

    // 收拢是渐进的：最旧那条从栈底一路挪到栈顶，中间必须有帧停在两者之间。
    const third = toastTrace(frames, 'third')
    expect(third.length).toBeGreaterThan(3)
    const thirdStart = third[0].top
    const thirdEnd = third[third.length - 1].top
    expect(thirdEnd).toBeLessThan(thirdStart - 8)
    expect(
      third.some((item) => item.top < thirdStart - 1 && item.top > thirdEnd + 1),
      '剩余项应逐帧收拢，而不是一帧跳到位',
    ).toBe(true)

    // 脱流项原地淡出：整段退场里它只该走 leave-to 那一次位移，不该跑到别处去。
    // 这一条是 before-leave 钉位的证伪装置——不钉的话 static position 会落到栈顶，
    // 中间那条会在淡出的同时一路滑到栈顶（实测走 46–51px），看起来像被吸上去。
    // 上界跟着票 07 的退场位移走：leave-to 从 8px 放大到 12px，再加 scale(.96) 让盒子
    // 上沿多下移约 0.8px（38px 高 × 0.04 / 2），合计约 12.8px，留 1px 采样余量。
    for (const tag of ['first', 'second']) {
      const trace = toastTrace(frames, tag)
      const index = trace.findIndex((item) => item.leaving)
      expect(index, tag + ' 应进入退场').toBeGreaterThan(0)
      const leavingTops = trace.slice(index).map((item) => item.top)
      const travel = Math.max(...leavingTops) - Math.min(...leavingTops)
      expect(travel, tag + ' 退场期间应原地淡出，不该滑到别处').toBeLessThanOrEqual(14)
    }

    // 终态：只剩最旧的一条，回到栈顶；两条离场项都从 DOM 移除。
    await expect(page.locator('.action-toast')).toHaveCount(1)
    const after = await readToastBoxes(page)
    expect(after[0].tag).toBe('third')
    expect(Math.abs(after[0].top - before[0].top), '剩下的那条应收拢到栈顶').toBeLessThanOrEqual(1)
    await expect(page.locator('[data-toast-probe="first"]')).toHaveCount(0)
    await expect(page.locator('[data-toast-probe="second"]')).toHaveCount(0)
  })

  test('Toast 退场期间不接点击，过渡结束后才从 DOM 移除', async ({ page, isMobile }) => {
    test.skip(isMobile, '频道右键菜单只在桌面布局可达')

    await showCopyToast(page)
    await showCopyToast(page)
    await expectToastsSettled(page, 2)
    await tagToasts(page, ['first', 'second'])
    const box = await page.locator('[data-toast-probe="first"]').boundingBox()
    if (!box) throw new Error('Toast 没有布局盒')

    await startToastSampler(page)
    await page.locator('[data-toast-probe="first"] .action-toast-close').click()

    // 退场期间点它原本所在的位置：不应再命中这一条（邻近那条会往上收拢到同一片区域，不能算它）。
    const hitDuringLeave = await page.evaluate(async ({ x, y }: { x: number, y: number }) => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
      const element = document.elementFromPoint(x, y)
      return element !== null && element.closest('[data-toast-probe="first"]') !== null
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
    expect(hitDuringLeave, '退场期间点它原本的坐标不应命中这一条').toBe(false)

    await page.waitForTimeout(400)
    const frames = await stopToastSampler(page)
    const trace = toastTrace(frames, 'first')
    const leaving = trace.filter((item) => item.leaving)
    expect(leaving.length, '关闭后应进入退场，元素仍在文档里').toBeGreaterThan(0)
    expect(leaving.every((item) => item.pointerEvents === 'none'), '退场一开始就应停止接收点击').toBe(true)
    expect(
      leaving.some((item) => item.opacity > 0.02 && item.opacity < 0.98),
      '退场期间应被淡到中间值，而不是硬切',
    ).toBe(true)

    const lastSeen = frames.reduce((last, frame, index) => frame.some((item) => item.tag === 'first') ? index : last, -1)
    expect(lastSeen, '应见过这条 Toast').toBeGreaterThanOrEqual(0)
    expect(frames.length - 1 - lastSeen, '移除后不应重新出现').toBeGreaterThan(3)
    await expect(page.locator('[data-toast-probe="first"]')).toHaveCount(0)
    await expect(page.locator('.action-toast')).toHaveCount(1)
  })

  test('悬停暂停计时期间不会重播一次进场', async ({ page, isMobile }) => {
    test.skip(isMobile, '频道右键菜单只在桌面布局可达')

    await startToastSampler(page)
    await showCopyToast(page)
    await expect(page.locator('.action-toast')).toHaveCount(1)
    await expectToastsSettled(page, 1)
    await tagToasts(page, ['hovered'])
    const box = await page.locator('[data-toast-probe="hovered"]').boundingBox()
    if (!box) throw new Error('Toast 没有布局盒')

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.evaluate(() => {
      const state = window as ToastSamplerWindow
      state.__toastHoverMark = state.__toastFrames?.length ?? 0
    })
    // success Toast 只活 2 秒：悬停超过 2 秒它还在这，说明计时真的被暂停了。
    await page.waitForTimeout(2_000)
    await expect(page.locator('[data-toast-probe="hovered"]'), '悬停期间不应被计时器收走').toHaveCount(1)
    await page.mouse.move(10, 700)
    await page.waitForTimeout(300)

    const frames = await stopToastSampler(page)
    const mark = await page.evaluate(() => (window as ToastSamplerWindow).__toastHoverMark ?? -1)

    // 进场确实发生过：悬停之前采到过中间透明度。
    const entering = frames.slice(0, Math.max(mark, 0)).flat().filter((item) => item.tag === '' || item.tag === 'hovered')
    expect(
      entering.some((item) => item.opacity > 0.02 && item.opacity < 0.98),
      '进场应经过中间透明度',
    ).toBe(true)

    // 悬停之后：同一条（同一个 DOM 节点，标记还在）自始至终不透明，没有第二次从 0 开始的淡入。
    const hovering = frames.slice(Math.max(mark, 0)).flat()
    expect(hovering.length, '悬停期间应采到帧').toBeGreaterThan(10)
    expect(hovering.every((item) => item.tag === 'hovered'), '悬停期间不应出现另一条 Toast（重挂载会丢掉标记）').toBe(true)
    expect(Math.min(...hovering.map((item) => item.opacity)), '悬停期间不应再淡入一次').toBeGreaterThanOrEqual(0.99)
  })

  test('两个栈的退场规则都真的生效（含戳一下栈）', async ({ page, isMobile }) => {
    test.skip(isMobile, '这两个栈只在桌面布局里长期存在')
    // 计算样式断言：在真实的两个栈里各注入一个「退场态」探针，读它被哪条规则命中。
    // 这条用例是脱流那条规则的证伪装置——.action-toast 自己写着 position: relative /
    // pointer-events: auto，且组件样式表晚于 motion.css 导入，裸写 .motion-toast-leave-active
    // 会被整条盖掉（此时这里读到 relative|auto），其余项只能在离场项被摘掉时跳一下。
    const readings = await page.evaluate(() => {
      const read = (stackSelector: string, itemClassName: string) => {
        const stack = document.querySelector(stackSelector)
        if (!stack) throw new Error('missing ' + stackSelector)
        const probe = document.createElement('div')
        probe.className = itemClassName + ' motion-toast-leave-active motion-toast-leave-to'
        probe.textContent = '退场探针'
        stack.append(probe)
        const style = getComputedStyle(probe)
        const reading = {
          position: style.position,
          pointerEvents: style.pointerEvents,
          opacity: style.opacity,
          transform: style.transform,
          transitionProperty: style.transitionProperty,
          transitionDuration: style.transitionDuration,
        }
        probe.remove()
        return reading
      }
      return {
        toast: read('.action-toast-stack', 'action-toast'),
        poke: read('.poke-prompt-stack', 'poke-prompt'),
      }
    })

    const exitMs = await readDurationTokenMs(page, '--motion-exit-float')
    for (const [name, reading] of Object.entries(readings)) {
      expect(reading.position, name + ' 的退场项应脱流').toBe('absolute')
      expect(reading.pointerEvents, name + ' 的退场项应停止接收点击').toBe('none')
      expect(Number.parseFloat(reading.opacity), name + ' 的退场终点应是透明').toBe(0)
      expect(reading.transform, name + ' 的退场终点应带位移/缩放').not.toBe('none')
      expect(reading.transitionProperty, name + ' 的退场应过渡 opacity 与 transform').toContain('opacity')
      expect(reading.transitionProperty, name + ' 的退场应过渡 opacity 与 transform').toContain('transform')
      // 退场用 exit 档的共享 token，不是进场的 --motion-float。
      const durations = reading.transitionDuration.split(',').map((value) => parseDurationMs(value))
      expect(
        durations.every((value) => Math.abs(value - exitMs) < 0.5),
        name + ' 的退场时长应取 --motion-exit-float，实测 ' + reading.transitionDuration,
      ).toBe(true)
    }
  })

  test('戳一下提示同样有进场，被顶替时走退场', async ({ browser, isMobile }) => {
    test.skip(isMobile, '戳一下提示栈在桌面布局上验证')
    // 真实入口要两条在线会话，而 poke.spec 在 5174 上因 WS 握手 403 已知不稳（见票 04 报告，
    // 本次已在干净 HEAD 上复现同样的两条红）。这里用 smoke.spec 已有的 routeWebSocket 先例，
    // 直接推一条 poke 事件进业务通道：走的仍是真实的 handleEvent → pokePromptStore.push →
    // TransitionGroup 这条链路，不碰产品代码、不加测试钩子。
    // routeWebSocket 必须在页面建立连接之前装好，所以这条用例自己开一个上下文。
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    let serverSocket: WebSocketRoute | null = null
    try {
      await page.routeWebSocket(/\/api\/ws\?/, (socket) => {
        serverSocket = socket
        socket.onMessage(() => {})
      })
      await loginMotionShell(page)
      await expect.poll(() => serverSocket !== null).toBe(true)

      await startPokeSampler(page)
      await serverSocket!.send(JSON.stringify({ type: 'poke', data: { actorUserId: 1, displayName: '第一位' } }))
      await expect(page.locator('.poke-prompt')).toHaveCount(1)
      await expect.poll(() => page.evaluate(() => Number.parseFloat(getComputedStyle(document.querySelector('.poke-prompt')!).opacity))).toBe(1)

      // 同一个人再戳一次会把上一条顶掉：旧的那条走退场，新的那条走进场。
      await serverSocket!.send(JSON.stringify({ type: 'poke', data: { actorUserId: 1, displayName: '第一位' } }))
      await page.waitForTimeout(500)
      const frames = await stopPokeSampler(page)

      expect(
        frames.some((frame) => frame.some((item) => item.opacity > 0.02 && item.opacity < 0.98)),
        '戳一下提示进场应经过中间透明度，而不是同步出现',
      ).toBe(true)
      expect(
        frames.some((frame) => frame.some((item) => item.leaving && item.position === 'absolute' && item.pointerEvents === 'none')),
        '被顶替的那条应脱流、不接点击地退出',
      ).toBe(true)
      // 顶替完成后仍然只有一条，不会把离场实例留在 DOM 里。
      await expect(page.locator('.poke-prompt')).toHaveCount(1)
      await page.waitForTimeout(400)
      await expect(page.locator('.poke-prompt')).toHaveCount(1)
    } finally {
      await context.close()
    }
  })
})

// ── 悬停与状态硬切补全（票 06）──────────────────────────────────────────────
//
// 这张表是审计清单 A/C/D/E 四节的**逐条**落地版本（B 节由票 02 修掉，这里只复核）。
// 每一行断言两件事，缺一不可：
//   ① 该状态**真的改了这个属性**（对比静止态与状态态的计算值）；
//   ② 该属性的名字出现在 transition-property 里（过渡真的盖住了它）。
// 只断言 ② 会放过「过渡了一个没变的属性」；只断言 ① 会放过「变了但硬切」。
// 不断言时长与曲线数值：那是票 07 的档位问题，本票只管「盖住了没有」。

type CoverageMode = 'replace' | 'focus'

type CoverageCase = {
  // 审计清单里的行号 + 一句话，失败时直接读得出是哪一条。
  name: string
  mode?: CoverageMode
  restingHtml: string
  restingSelector: string
  stateHtml?: string
  stateSelector?: string
  pseudo?: '::before'
  // 该状态实际改变的属性，逐个断言：值确实变了，且 transition-property 覆盖了它。
  properties: string[]
  // 不允许出现在 transition-property 里的属性（本票明确不过渡布局属性）。
  forbidden?: string[]
}

const coverageCases: CoverageCase[] = [
  // ── A. 交互态 ────────────────────────────────────────────────────────────
  {
    name: 'A3 .account-trigger[aria-expanded=true] .avatar 的品牌色描边',
    restingHtml: '<button class="account-trigger"><span class="avatar">A</span></button>',
    restingSelector: '.avatar',
    stateHtml: '<button class="account-trigger" aria-expanded="true"><span class="avatar">A</span></button>',
    stateSelector: '.avatar',
    properties: ['box-shadow'],
  },
  {
    name: 'A4 .channel-row.selected 的行首竖条（常驻伪元素只淡入）',
    restingHtml: '<button class="channel-row"></button>',
    restingSelector: '.channel-row',
    stateHtml: '<button class="channel-row selected"></button>',
    stateSelector: '.channel-row',
    pseudo: '::before',
    properties: ['opacity'],
    // 竖条不许靠改几何点亮：width/left/top/bottom 会触发布局，每帧重排整行。
    forbidden: ['width', 'left', 'top', 'bottom'],
  },
  {
    name: 'A5 .member-row:focus-visible 的 inset 焦点环',
    mode: 'focus',
    restingHtml: '<div class="member-row" tabindex="0"></div>',
    restingSelector: '.member-row',
    properties: ['box-shadow'],
  },
  {
    name: 'A6 .avatar-trigger:focus-visible 的焦点环',
    mode: 'focus',
    restingHtml: '<button class="avatar-trigger"></button>',
    restingSelector: '.avatar-trigger',
    properties: ['box-shadow'],
  },
  {
    name: 'A7 .icon-button.muted-speaking-reminder 的双层 ring',
    restingHtml: '<button class="icon-button"></button>',
    restingSelector: '.icon-button',
    stateHtml: '<button class="icon-button muted-speaking-reminder"></button>',
    stateSelector: '.icon-button',
    properties: ['box-shadow'],
  },
  // ── C. 业务状态 ──────────────────────────────────────────────────────────
  {
    name: 'C1 .invite-row.inactive 的整行压暗',
    restingHtml: '<div class="invite-row"></div>',
    restingSelector: '.invite-row',
    stateHtml: '<div class="invite-row inactive"></div>',
    stateSelector: '.invite-row',
    properties: ['opacity'],
  },
  {
    name: 'C2 .invite-status.active 的胶囊配色',
    restingHtml: '<span class="invite-status">可用</span>',
    restingSelector: '.invite-status',
    stateHtml: '<span class="invite-status active">可用</span>',
    stateSelector: '.invite-status',
    properties: ['color', 'background-color'],
  },
  {
    name: 'C3 .voice-connection-panel.connected 的圆点光晕',
    restingHtml: '<div class="voice-connection-panel"><span class="connection-indicator"></span></div>',
    restingSelector: '.connection-indicator',
    stateHtml: '<div class="voice-connection-panel connected"><span class="connection-indicator"></span></div>',
    stateSelector: '.connection-indicator',
    properties: ['box-shadow'],
  },
  {
    name: 'C4 .composer.disabled 的整块压暗',
    restingHtml: '<div class="composer"></div>',
    restingSelector: '.composer',
    stateHtml: '<div class="composer disabled"></div>',
    stateSelector: '.composer',
    properties: ['opacity'],
  },
  {
    name: 'C6 .guild-button.metadata-only 的整枚压暗',
    restingHtml: '<button class="guild-button"></button>',
    restingSelector: '.guild-button',
    stateHtml: '<button class="guild-button metadata-only"></button>',
    stateSelector: '.guild-button',
    properties: ['opacity'],
  },
  {
    name: 'C7 .voice-member-name.speaking 的说话变色',
    restingHtml: '<span class="voice-member-name">甲</span>',
    restingSelector: '.voice-member-name',
    stateHtml: '<span class="voice-member-name speaking">甲</span>',
    stateSelector: '.voice-member-name',
    properties: ['color'],
  },
  // ── D. 禁用态（6 条）─────────────────────────────────────────────────────
  {
    // base.css 的 button:disabled 是 0,1,1：它必须压得过组件自己的 0,1,0 简写，
    // 否则「一处修 6 条」只是纸面说法。这里用自带简写的 .primary-button 实测。
    name: 'D1 base.css button:disabled 的 opacity（对自带简写的按钮也生效）',
    restingHtml: '<button class="primary-button" type="button">发送</button>',
    restingSelector: '.primary-button',
    stateHtml: '<button class="primary-button" type="button" disabled>发送</button>',
    stateSelector: '.primary-button',
    properties: ['opacity'],
  },
  {
    name: 'D2 .avatar-trigger:disabled 的 opacity',
    restingHtml: '<button class="avatar-trigger"></button>',
    restingSelector: '.avatar-trigger',
    stateHtml: '<button class="avatar-trigger" disabled></button>',
    stateSelector: '.avatar-trigger',
    properties: ['opacity'],
  },
  {
    name: 'D3 .profile-card-call-button:disabled 的 opacity',
    restingHtml: '<button class="profile-card-call-button"></button>',
    restingSelector: '.profile-card-call-button',
    stateHtml: '<button class="profile-card-call-button" disabled></button>',
    stateSelector: '.profile-card-call-button',
    properties: ['opacity'],
  },
  {
    name: 'D4 .account-delete-confirm:disabled 的 opacity',
    restingHtml: '<button class="account-delete-confirm">删除</button>',
    restingSelector: '.account-delete-confirm',
    stateHtml: '<button class="account-delete-confirm" disabled>删除</button>',
    stateSelector: '.account-delete-confirm',
    properties: ['opacity'],
  },
  {
    name: 'D5 .voice-device-list button:disabled 的 opacity',
    restingHtml: '<div class="voice-device-list"><button>麦克风</button></div>',
    restingSelector: '.voice-device-list button',
    stateHtml: '<div class="voice-device-list"><button disabled>麦克风</button></div>',
    stateSelector: '.voice-device-list button',
    properties: ['opacity'],
  },
  {
    name: 'D6 .channel-action-menu button:disabled 的 opacity',
    restingHtml: '<div class="channel-action-menu"><button>复制</button></div>',
    restingSelector: '.channel-action-menu button',
    stateHtml: '<div class="channel-action-menu"><button disabled>复制</button></div>',
    stateSelector: '.channel-action-menu button',
    // 这一条同时改 color（--muted → --faint），所以颜色也在覆盖范围内。
    properties: ['opacity', 'color'],
  },
  // ── E. 微态 ──────────────────────────────────────────────────────────────
  {
    name: 'E1 .quality-bars i.lit 的信号格底色',
    restingHtml: '<span class="quality-bars"><i></i></span>',
    restingSelector: '.quality-bars i',
    stateHtml: '<span class="quality-bars"><i class="lit"></i></span>',
    stateSelector: '.quality-bars i',
    properties: ['background-color'],
  },
  {
    name: 'E2 .background-audio-status(.inactive) 的颜色',
    restingHtml: '<span class="background-audio-status"></span>',
    restingSelector: '.background-audio-status',
    stateHtml: '<span class="background-audio-status inactive"></span>',
    stateSelector: '.background-audio-status',
    properties: ['color'],
  },
]

type CoverageReading = {
  transitionProperty: string
  // 每个属性的「静止态值 → 状态态值」。
  changes: Array<{ property: string, resting: string, state: string }>
}

// 探针是普通 DOM，不碰产品代码，也不需要登录——样式表在登录页就已就位。
// 分四步：插桩 → 等一拍 → 读并摘掉。
// 为什么必须等一拍：有几条规则带进场动画（motion.css 的 motion-content-in，
// 其中就有 .account-delete-confirm），它在第一帧的 opacity 正是 0；
// 不等就会把「动画的起点」当成「静止态的值」，断言随即失真。
// 焦点态多一步：applyFocus 在读完成静止态之后才聚焦，否则两边读到同一个值。
async function mountCoverage(page: Page, testCase: CoverageCase): Promise<void> {
  await page.evaluate((testCase) => {
    const mount = (html: string, id: string): void => {
      const host = document.createElement('div')
      host.id = id
      // 放在视口内：键盘聚焦与 :focus-visible 都需要元素真的可聚焦、可命中。
      host.style.cssText = 'position: fixed; left: 8px; top: 8px; z-index: 9999; background: transparent'
      host.innerHTML = html
      document.body.append(host)
    }
    mount(testCase.restingHtml, 'coverage-resting')
    // 焦点态只有一份 DOM：静止态与焦点态是同一个元素，靠 applyFocus 在中途切换，
    // 所以这一档不能同时挂两份（挂两份时先读的那份会永远停在焦点态）。
    const stateHostId = testCase.mode === 'focus' ? 'coverage-resting' : 'coverage-state'
    if (stateHostId === 'coverage-state') mount(testCase.stateHtml ?? testCase.restingHtml, 'coverage-state')
  }, testCase)
  // 等过 --motion-instant（100ms）：进场动画跑完、过渡也落在终值上。
  await page.waitForTimeout(300)
}

// 焦点态专用：在读完成静止态之后才聚焦，否则静止态读到的是焦点态的值
// （第一版就是这个顺序，两条 focus-visible 用例因此报「两边一样」）。
async function applyFocus(page: Page, testCase: CoverageCase): Promise<void> {
  await page.evaluate((testCase) => {
    const element = document.querySelector('#coverage-resting ' + testCase.restingSelector) as HTMLElement | null
    if (!element) throw new Error('探针里找不到 ' + testCase.restingSelector)
    // focusVisible 选项是 Chromium 提供的：脚本聚焦也能拿到 :focus-visible，
    // 不必模拟键盘 Tab（也不会被「上一次是鼠标点击」污染）。
    element.focus({ focusVisible: true })
  }, testCase)
  await page.waitForTimeout(300)
}

async function readResting(page: Page, testCase: CoverageCase): Promise<Record<string, string>> {
  return page.evaluate((testCase) => {
    const host = document.querySelector('#coverage-resting')
    if (!host) throw new Error('静止态探针不存在')
    const element = host.querySelector(testCase.restingSelector)
    if (!element) throw new Error('探针里找不到 ' + testCase.restingSelector)
    const style = getComputedStyle(element, testCase.pseudo ?? null)
    const values: Record<string, string> = {}
    for (const property of testCase.properties) values[property] = style.getPropertyValue(property)
    return values
  }, testCase)
}

async function readCoverage(
  page: Page,
  testCase: CoverageCase,
  restingValues: Record<string, string>,
): Promise<CoverageReading> {
  return page.evaluate(({ testCase, restingValues }) => {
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

    const read = (hostId: string, selector: string, pseudo?: string): CSSStyleDeclaration => {
      const host = document.querySelector(hostId)
      if (!host) throw new Error('探针 ' + hostId + ' 不存在')
      const element = host.querySelector(selector)
      if (!element) throw new Error('探针里找不到 ' + selector)
      return getComputedStyle(element, pseudo ?? null)
    }

    // 焦点态只有一份 DOM：静止态已在 applyFocus 之前由 readResting 读走，
    // 这里读到的就是聚焦之后的值。
    const stateHostId = testCase.mode === 'focus' ? '#coverage-resting' : '#coverage-state'
    const stateSelector = testCase.mode === 'focus'
      ? testCase.restingSelector
      : (testCase.stateSelector ?? testCase.restingSelector)
    const stateStyle = read(stateHostId, stateSelector, testCase.pseudo)

    // 取值必须在摘掉探针之前完成：CSSStyleDeclaration 是活动的，元素离开文档后
    // 每个属性都会读回空串（第一版就是这么把自己坑红的）。
    const reading: CoverageReading = {
      transitionProperty: splitTopLevel(stateStyle.transitionProperty).join(', '),
      changes: testCase.properties.map((property) => ({
        property,
        resting: restingValues[property],
        state: stateStyle.getPropertyValue(property),
      })),
    }
    document.querySelectorAll('#coverage-resting, #coverage-state').forEach((host) => host.remove())
    return reading
  }, { testCase, restingValues })
}

test.describe('悬停与状态硬切补全（票 06）', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
      .not.toBe('rgba(0, 0, 0, 0)')
  })

  for (const testCase of coverageCases) {
    test(testCase.name + ' 的变化属性在 transition-property 里', async ({ page }) => {
      await mountCoverage(page, testCase)
      // 先读静止态，再切到状态态/聚焦——顺序反了会把状态值当成静止态（实测两边一样）。
      const restingValues = await readResting(page, testCase)
      if (testCase.mode === 'focus') await applyFocus(page, testCase)
      const reading = await readCoverage(page, testCase, restingValues)

      expect(reading.transitionProperty, testCase.name + ' 不应写 transition-property: all').not.toContain('all')
      for (const change of reading.changes) {
        // ① 这个状态真的改了这个属性——否则「覆盖」是空的。
        expect(
          change.state,
          testCase.name + ' 应真的改变 ' + change.property + '，实测两边都是 ' + change.resting,
        ).not.toBe(change.resting)
        // ② 过渡盖住了它。
        expect(
          reading.transitionProperty,
          testCase.name + ' 的 transition-property 应包含 ' + change.property + '，实测为 ' + reading.transitionProperty,
        ).toContain(change.property)
      }
      for (const property of testCase.forbidden ?? []) {
        expect(
          reading.transitionProperty,
          testCase.name + ' 不应过渡 ' + property + '（会触发布局）',
        ).not.toContain(property)
      }
    })
  }

  // A1 与 A2 是悬停态：:hover 不能被「注入一个类」模拟，必须真的把指针移上去。
  // 探针摆在视口内，用 hover 触发真实悬停，再读计算样式。
  test('A1 .rail-logo:hover 的 opacity 与 A2 .account-trigger:hover .avatar 的 filter 都走过渡', async ({ page }) => {
    await page.evaluate(() => {
      const host = document.createElement('div')
      host.id = 'hover-probe'
      // .rail-logo 是 <span>，只有作为 flex 项时才拿到 52×52（真实页面里它在 .guild-rail 里）。
      // 探针容器照抄这个上下文，否则 span 保持 display:inline，盒子是 0×0、hover 打不中。
      host.style.cssText = 'position: fixed; left: 8px; top: 8px; z-index: 9999; display: flex; align-items: center; gap: 8px'
      host.innerHTML = [
        '<span class="rail-logo" id="probe-logo"></span>',
        '<button class="account-trigger" id="probe-account"><span class="avatar">A</span></button>',
      ].join('')
      document.body.append(host)
    })

    const read = (selector: string, property: string) => page.evaluate(
      ({ selector, property }) => {
        const element = document.querySelector(selector)
        if (!element) throw new Error('missing ' + selector)
        return getComputedStyle(element).getPropertyValue(property)
      },
      { selector, property },
    )

    // 静止态：指针停在角落，没有任何悬停。
    await page.mouse.move(1400, 880)
    const logoResting = await read('#probe-logo', 'opacity')
    const avatarResting = await read('#probe-account .avatar', 'filter')

    await page.locator('#probe-logo').hover()
    await page.locator('#probe-account').hover()
    const logoHovered = await read('#probe-logo', 'opacity')
    const avatarHovered = await read('#probe-account .avatar', 'filter')

    // ① 悬停真的改了这两个属性。
    expect(logoHovered, '悬停应压暗 logo').not.toBe(logoResting)
    expect(avatarHovered, '悬停应提亮头像').not.toBe(avatarResting)

    // ② 过渡盖住了它们——filter 写在子元素 .avatar 上，不是触发按钮上。
    const logoTransition = await read('#probe-logo', 'transition-property')
    const avatarTransition = await read('#probe-account .avatar', 'transition-property')
    expect(logoTransition, 'logo 的过渡应包含 opacity，实测 ' + logoTransition).toContain('opacity')
    expect(avatarTransition, '头像的过渡应包含 filter，实测 ' + avatarTransition).toContain('filter')
    // A3 的描边与 A2 的滤镜共用 .avatar 这一条过渡声明。
    expect(avatarTransition, '头像的过渡应包含 box-shadow（A3 共用同一元素），实测 ' + avatarTransition).toContain('box-shadow')

    await page.evaluate(() => document.querySelector('#hover-probe')?.remove())
  })

  // B 节复核：票 02 的修复是「按压值走 :where(...)，过渡声明落在各组件的简写里」。
  // 本票往若干组件里加了新的 transition 简写，任何一个漏掉 scale 都会把按压弹簧重置掉。
  test('B 复核：九枚按压按钮都仍然过渡 scale', async ({ page }) => {
    // pressableSelectors 里带的是 CSS 选择器（'.primary-button'），注入 DOM 时要去掉前导点，
    // 否则 className 会变成 '.primary-button' 这个不存在的类，读到的是初始值 all。
    const readings = await page.evaluate((selectors: readonly string[]) => selectors.map((selector) => {
      const className = selector.replace(/^\./, '')
      const host = document.createElement('div')
      host.style.cssText = 'position: fixed; left: -9999px; top: 0'
      const button = document.createElement('button')
      button.className = className
      button.textContent = 'probe'
      host.append(button)
      document.body.append(host)
      const transitionProperty = getComputedStyle(button).transitionProperty
      host.remove()
      return { className, transitionProperty }
    }), pressableSelectors)

    for (const reading of readings) {
      expect(
        reading.transitionProperty,
        '.' + reading.className + ' 的过渡应仍包含 scale（本票新增的简写不能把它整组重置）',
      ).toContain('scale')
    }

    // 本票给 .icon-button.muted-speaking-reminder 新写了一条 0,2,0 的简写：它压过 .icon-button，
    // 如果漏写 scale，这枚按钮的按压反馈会静默失效。单列一条钉住。
    const reminder = await page.evaluate(() => {
      const host = document.createElement('div')
      host.style.cssText = 'position: fixed; left: -9999px; top: 0'
      host.innerHTML = '<button class="icon-button muted-speaking-reminder"></button>'
      document.body.append(host)
      const style = getComputedStyle(host.querySelector('button') as Element)
      const reading = {
        transitionProperty: style.transitionProperty,
        transitionTimingFunction: style.transitionTimingFunction,
      }
      host.remove()
      return reading
    })
    expect(reminder.transitionProperty, '静音提醒按钮的过渡应仍包含 scale').toContain('scale')
    expect(reminder.transitionTimingFunction, '静音提醒按钮的 scale 仍应走弹簧曲线').toContain('linear(')
  })

  // A4 的几何钉：竖条从「凭空出现」改成「常驻 + 淡入」，观感必须与原来一致——
  // 位置与宽度一个像素都不许动，否则就不是补过渡，而是改了设计。
  test('A4 频道竖条的几何与行盒在选中前后完全一致', async ({ page }) => {
    const geometry = await page.evaluate(() => {
      const host = document.createElement('div')
      host.style.cssText = 'position: fixed; left: 8px; top: 8px; width: 283px; z-index: 9999'
      host.innerHTML = '<button class="channel-row"></button><button class="channel-row selected"></button>'
      document.body.append(host)

      const read = (element: Element) => {
        const box = element.getBoundingClientRect()
        const bar = getComputedStyle(element, '::before')
        return {
          row: { width: box.width, height: box.height, left: box.left, top: box.top },
          bar: { width: bar.width, left: bar.left, top: bar.top, bottom: bar.bottom, opacity: bar.opacity },
        }
      }
      const [resting, selected] = Array.from(host.querySelectorAll('.channel-row'))
      const reading = { resting: read(resting), selected: read(selected) }
      host.remove()
      return reading
    })

    const { resting, selected } = geometry
    // 行盒：选中不改宽度/高度，也不因为伪元素而挪位。
    expect(selected.row.width, '选中前后的行宽应一致').toBe(resting.row.width)
    expect(selected.row.height, '选中前后的行高应一致').toBe(resting.row.height)
    // 竖条的几何：位置、宽度、上下内缩全部一致，只有 opacity 不同。
    expect(selected.bar.width, '竖条宽度应恒为 3px').toBe(resting.bar.width)
    expect(selected.bar.width).toBe('3px')
    expect(selected.bar.left).toBe(resting.bar.left)
    expect(selected.bar.top).toBe(resting.bar.top)
    expect(selected.bar.bottom).toBe(resting.bar.bottom)
    expect(resting.bar.opacity, '未选中时应完全透明（常驻但看不见）').toBe('0')
    expect(selected.bar.opacity, '选中时应完全不透明').toBe('1')
  })

  // C5 是结构修复而不是过渡：戳一下之后按钮不许变宽，否则整排按钮跳一格。
  // 断言几何，不断言任何过渡——这一条恰恰要证明「没有靠过渡去糊」。
  test('C5 戳一下按钮在「已戳」状态下尺寸与邻居位置都不变', async ({ page }) => {
    const geometry = await page.evaluate(() => {
      const host = document.createElement('div')
      host.style.cssText = 'position: fixed; left: 8px; top: 8px; z-index: 9999'
      host.innerHTML = [
        '<div class="profile-card-call-row" id="call-row">',
        '  <button class="profile-card-call-button" id="call"></button>',
        '  <button class="profile-card-call-button poke" id="poke"><svg width="16" height="16"></svg></button>',
        '  <button class="profile-card-call-button block" id="block"></button>',
        '</div>',
      ].join('')
      document.body.append(host)

      const snapshot = () => {
        const poke = document.querySelector('#poke') as HTMLElement
        const row = document.querySelector('#call-row') as HTMLElement
        const block = document.querySelector('#block') as HTMLElement
        const box = poke.getBoundingClientRect()
        const blockBox = block.getBoundingClientRect()
        const rowBox = row.getBoundingClientRect()
        return {
          width: box.width,
          height: box.height,
          left: box.left,
          scrollWidth: poke.scrollWidth,
          blockLeft: blockBox.left,
          rowWidth: rowBox.width,
          // 「戳一下」时按钮里是图标；「已戳」时换成 <span>。
          label: poke.textContent?.trim() ?? '',
        }
      }

      const before = snapshot()
      // 复刻组件里的状态切换：加 .poked 类，把图标换成文案。
      const poke = document.querySelector('#poke') as HTMLElement
      poke.classList.add('poked')
      poke.textContent = '已戳'
      const after = snapshot()
      const transitionProperty = getComputedStyle(poke).transitionProperty
      host.remove()
      return { before, after, transitionProperty }
    })

    const { before, after } = geometry
    expect(before.label, '切换前文案应为空（只有图标）').toBe('')
    expect(after.label, '切换后应显示「已戳」').toBe('已戳')

    // 盒模型一动不动：宽高、左边、内容宽度全部相同。
    expect(after.width, '戳一下前后的按钮宽度应一致').toBe(before.width)
    expect(after.height, '戳一下前后的按钮高度应一致').toBe(before.height)
    expect(after.left, '戳一下前后的按钮左边应一致').toBe(before.left)
    expect(after.scrollWidth, '戳一下前后的内容宽度应一致（文案不许撑开按钮）').toBe(before.scrollWidth)
    // 邻居与整行也不许被推走。
    expect(after.blockLeft, '右边的呼叫屏蔽按钮不应被推走').toBe(before.blockLeft)
    expect(after.rowWidth, '整行宽度不应变化').toBe(before.rowWidth)

    // 而且不是靠过渡尺寸糊过去的：width / font-size 都不在过渡列表里。
    expect(geometry.transitionProperty).not.toContain('width')
    expect(geometry.transitionProperty).not.toContain('font-size')
  })

  // 真实页面上的几何复核：点第二个文字频道，两个行盒与竖条几何都不动。
  // 注入探针能证明 CSS 形状不变，这一条证明真实 DOM 上点选也不会引起重排。
  test('A4 真实频道行：切换选中不改变行盒宽度与竖条几何', async ({ page, isMobile }) => {
    // 移动端频道行在抽屉里（不打开就不可见），而抽屉的开合本身会改变行盒几何——
    // 那测的是抽屉不是竖条。这条用例只覆盖桌面常驻的频道栏，与本节其他用例同一原则。
    test.skip(isMobile, '频道栏在移动端是抽屉，行不常驻可见')
    await page.goto('/')
    await page.getByLabel('登录名').fill(username)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('heading', { name: '文字聊天', exact: true })).toBeVisible()
    const changelog = page.getByRole('dialog', { name: '更新日志' })
    if (await changelog.isVisible()) await changelog.getByTitle('关闭').click()
    await expect(changelog).toHaveCount(0)

    const rows = page.locator('.channel-scroll > .channel-row')
    const rowCount = await rows.count()
    test.skip(rowCount < 2, '需要至少两个文字频道才能切换选中')

    const readRows = () => page.evaluate(() => Array.from(document.querySelectorAll('.channel-scroll > .channel-row')).map((element) => {
      const box = element.getBoundingClientRect()
      const bar = getComputedStyle(element, '::before')
      return {
        width: box.width,
        height: box.height,
        top: box.top,
        barWidth: bar.width,
        barLeft: bar.left,
        barTop: bar.top,
        barBottom: bar.bottom,
        barOpacity: bar.opacity,
      }
    }))

    const before = await readRows()
    const target = rows.nth(1)
    // 先滚到可见再点：滚动与点击分开，避免命中判断被视口变化搅乱。
    await target.scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    await target.click()
    await expect.poll(() => target.evaluate((element) => element.classList.contains('selected'))).toBe(true)
    await page.waitForTimeout(300)
    const after = await readRows()

    expect(after.length, '频道切换不应改变频道数量').toBe(before.length)
    before.forEach((beforeRow, index) => {
      const afterRow = after[index]
      // 行盒：选中/取消选中前后完全一致——伪元素不占位。
      expect(afterRow.width, '第 ' + (index + 1) + ' 行切换选中后宽度应不变').toBe(beforeRow.width)
      expect(afterRow.height, '第 ' + (index + 1) + ' 行切换选中后高度应不变').toBe(beforeRow.height)
      expect(afterRow.top, '第 ' + (index + 1) + ' 行切换选中后位置应不变').toBe(beforeRow.top)
      // 竖条几何：宽度、左缘、上下内缩恒定，只有透明度在动。
      expect(afterRow.barWidth).toBe(beforeRow.barWidth)
      expect(afterRow.barLeft).toBe(beforeRow.barLeft)
      expect(afterRow.barTop).toBe(beforeRow.barTop)
      expect(afterRow.barBottom).toBe(beforeRow.barBottom)
    })
    // 选中确实换了一行：新选中的那行竖条不透明，旧的那行归零。
    expect(after[1].barOpacity, '新选中的频道应显示竖条').toBe('1')
    expect(after[0].barOpacity, '取消选中的频道竖条应完全透明').toBe('0')
  })
})

// ── 位移放大与弹簧落地（票 07）────────────────────────────────────────────────
//
// 这一票把进场位移从 3–8px 放大到 8–16px、缩放从 1.5% 放大到 4%，并给进场装上弹簧。
// 断言口径（只读计算样式与几何，不截图、不看动画帧序）：
//   ① 进场首帧的 translateY 与 scale 落在规格表要求的量级；
//   ② 整段进场越过终点的最大像素（过冲）≤ 4px —— 「位移 × 过冲率」的硬封顶；
//   ③ transform 这一路是弹簧（linear(...)），退场那一路不是（cubic-bezier ease-out，--motion-exit-ease）。
// 位移的符号一并钉住：规格表只给量级，方向沿用改动前的值（浮层/弹层/Toast 向下为正、
// 列表向上为负）。写反方向会被「首帧 translateY」抓住。

type MotionEnterCase = {
  name: string
  // 进场态探针：把 Vue 会挂的两个类直接挂到真实类名的元素上（弹层的父级结构按真实 DOM 搭）。
  html: string
  // 被动画的元素（不填 = 根节点自己）；弹层动的是根节点里的面板。
  target?: string
  translateY: number
  scale: number
  // 期望的 transform 档位：共享词汇里的时长 token 名；null = 这一面**不**套弹簧
  // （高频面/装饰性/超封顶的例外）。
  springDurationToken: string | null
}

const motionEnterCases: MotionEnterCase[] = [
  {
    name: '锚定浮层（.motion-popover）',
    html: '<div class="motion-popover-enter-active motion-popover-enter-from">菜单</div>',
    translateY: 8,
    scale: 0.96,
    springDurationToken: '--motion-dur-spring-snappy',
  },
  {
    name: '居中弹层（.motion-modal 的面板）',
    html: '<div class="modal-backdrop motion-modal-enter-active motion-modal-enter-from"><section class="settings-panel">面板</section></div>',
    target: '.settings-panel',
    translateY: 16,
    scale: 0.96,
    springDurationToken: '--motion-dur-spring-snappy',
  },
  {
    name: 'Toast（.motion-toast）',
    html: '<div class="action-toast motion-toast-enter-active motion-toast-enter-from">提示</div>',
    // 方向取负：设计文档「Toast 从页面顶部进入」，栈固定在 top:16px，从上方落入。
    translateY: -12,
    scale: 0.96,
    springDurationToken: '--motion-dur-spring-snappy',
  },
  {
    name: '戳一下提示（强调动作 → bouncy）',
    html: '<div class="poke-prompt-stack"><div class="poke-prompt motion-toast-enter-active motion-toast-enter-from">戳</div></div>',
    target: '.poke-prompt',
    // 与操作反馈 Toast 同组规则，方向同样取负（都从页面上方落入）。
    translateY: -12,
    scale: 0.96,
    springDurationToken: '--motion-dur-spring-bouncy',
  },
  {
    name: '普通列表（.motion-list）',
    html: '<div class="motion-list-enter-active motion-list-enter-from">一行</div>',
    translateY: -8,
    scale: 1,
    springDurationToken: '--motion-dur-spring-snappy',
  },
  {
    name: '语音参与者列表（高频例外，无弹簧）',
    html: '<div class="motion-roster-enter-active motion-roster-enter-from">参与者</div>',
    translateY: -4,
    scale: 1,
    springDurationToken: null,
  },
]

type MotionLeaveCase = {
  name: string
  html: string
  target?: string
  translateY: number
  scale: number
  // 退场时长的 token 名。shorterThanToken：退场应比进场快——外部可观察的节奏关系，
  // 不依赖任何一个具体毫秒数。
  durationToken: string
  shorterThanToken?: string
  // 退场缓动的 token 名：读页面真值比较，不抄某一档的具体曲线字符串。
  timingToken: string
}

// 退场那一路的期望：同一组 from/to 值、exit 档时长、--motion-exit-ease，一个弹簧都不能有。
const motionLeaveCases: MotionLeaveCase[] = [
  {
    name: '锚定浮层',
    html: '<div class="motion-popover-leave-active motion-popover-leave-to">菜单</div>',
    translateY: 8,
    scale: 0.96,
    durationToken: '--motion-exit-float',
    shorterThanToken: '--motion-dur-spring-snappy',
    timingToken: '--motion-exit-ease',
  },
  {
    name: '居中弹层',
    html: '<div class="modal-backdrop motion-modal-leave-active motion-modal-leave-to"><section class="settings-panel">面板</section></div>',
    target: '.settings-panel',
    translateY: 16,
    scale: 0.96,
    durationToken: '--motion-exit-spatial',
    shorterThanToken: '--motion-dur-spring-snappy',
    timingToken: '--motion-exit-ease',
  },
  {
    name: 'Toast',
    html: '<div class="action-toast motion-toast-leave-active motion-toast-leave-to">提示</div>',
    // 退场沿进入方向返回：进场从上方 12px 落入，退场就回到上方 12px。
    translateY: -12,
    scale: 0.96,
    durationToken: '--motion-exit-float',
    shorterThanToken: '--motion-dur-spring-snappy',
    timingToken: '--motion-exit-ease',
  },
  {
    name: '普通列表',
    html: '<div class="motion-list-leave-active motion-list-leave-to">一行</div>',
    translateY: -8,
    scale: 1,
    durationToken: '--motion-exit-float',
    shorterThanToken: '--motion-dur-spring-snappy',
    timingToken: '--motion-exit-ease',
  },
  {
    name: '语音参与者列表',
    html: '<div class="motion-roster-leave-active motion-roster-leave-to">参与者</div>',
    translateY: -4,
    scale: 1,
    durationToken: '--motion-float',
    // 高频面整组（进出场）都保持无过冲的 --motion-ease-out，不受退场专用 token 那条约束。
    timingToken: '--motion-ease-out',
  },
]
type MotionReading = {
  translateY: number
  scale: number
  opacity: number
  properties: string
  transformDuration: string
  transformTiming: string
}

// 把「进场态 / 退场态」的类挂到真实类名的元素上，直接读 transform 矩阵与 transform 那一路的
// 过渡参数。这是 Vue 在过渡期间挂的同一批类，测的是同一份 CSS，不需要走真实交互。
async function readMotionState(page: Page, html: string, targetSelector?: string): Promise<MotionReading> {
  return page.evaluate(({ html, target }) => {
    // 顶层逗号切分：linear() 与 cubic-bezier() 内部的逗号不能切开。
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
    // transition-duration / -timing-function 会按 CSS 规则循环取值（列表可以比 property 短）。
    const at = (list: string[], index: number): string => list.length === 0 ? '' : list[index % list.length]

    const host = document.createElement('div')
    host.style.cssText = 'position: fixed; left: 0; top: 0; z-index: -1; pointer-events: none'
    host.innerHTML = html
    document.body.append(host)
    const root = host.firstElementChild
    const element = target ? root?.querySelector(target) : root
    if (!element) throw new Error('探针里找不到 ' + (target ?? '根节点'))

    const style = getComputedStyle(element)
    const matrix = style.transform === 'none' ? new DOMMatrix() : new DOMMatrix(style.transform)
    const properties = splitTopLevel(style.transitionProperty)
    const index = Math.max(properties.indexOf('transform'), 0)
    const reading = {
      translateY: matrix.m42,
      scale: matrix.m11,
      opacity: Number.parseFloat(style.opacity),
      properties: properties.join(', '),
      transformDuration: at(splitTopLevel(style.transitionDuration), index),
      transformTiming: at(splitTopLevel(style.transitionTimingFunction), index),
    }
    host.remove()
    return reading
  }, { html, target: targetSelector ?? null })
}

type MotionFrame = {
  translateY: number
  scale: number
  opacity: number
  transformTiming: string
  transformDuration: string
}

type MotionSamplerWindow = Window & {
  __motionFrames?: MotionFrame[]
  __motionSampler?: number
}

// 逐帧采样一个浮层（或其面板）的计算 transform 矩阵。采样必须在触发之前开始——
// 进场首帧只存在一两帧，晚一步就只能看到已经走掉一半的位移。
async function startMotionSampler(page: Page, rootSelector: string, childSelector?: string): Promise<void> {
  await page.evaluate(({ rootSelector, childSelector }) => {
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
    const state = window as MotionSamplerWindow
    if (state.__motionSampler !== undefined) cancelAnimationFrame(state.__motionSampler)
    state.__motionFrames = []
    const tick = () => {
      const root = document.querySelector(rootSelector)
      const element = root ? (childSelector ? root.querySelector(childSelector) : root) : null
      if (element) {
        const style = getComputedStyle(element)
        const matrix = style.transform === 'none' ? new DOMMatrix() : new DOMMatrix(style.transform)
        const properties = splitTopLevel(style.transitionProperty)
        const index = Math.max(properties.indexOf('transform'), 0)
        const durations = splitTopLevel(style.transitionDuration)
        const timings = splitTopLevel(style.transitionTimingFunction)
        state.__motionFrames!.push({
          translateY: matrix.m42,
          scale: matrix.m11,
          opacity: Number.parseFloat(style.opacity),
          transformDuration: durations.length === 0 ? '' : durations[index % durations.length],
          transformTiming: timings.length === 0 ? '' : timings[index % timings.length],
        })
      }
      state.__motionSampler = requestAnimationFrame(tick)
    }
    tick()
  }, { rootSelector, childSelector: childSelector ?? null })
}

async function stopMotionSampler(page: Page): Promise<MotionFrame[]> {
  return page.evaluate(() => {
    const state = window as MotionSamplerWindow
    if (state.__motionSampler !== undefined) cancelAnimationFrame(state.__motionSampler)
    state.__motionSampler = undefined
    return state.__motionFrames ?? []
  })
}

// 过冲 = 越过终点（translateY = 0）之后又往外走的最大像素。
// 进场从 +8 往 0 走，弹簧会让它下探到 -0.66；从 -12 往 0 走则上探到 +1.0。
function overshootPx(frames: MotionFrame[]): number {
  if (frames.length === 0) return 0
  const start = frames[0].translateY
  const values = frames.map((frame) => frame.translateY)
  const extreme = start >= 0 ? Math.min(...values) : Math.max(...values)
  return start >= 0 ? Math.max(0, -extreme) : Math.max(0, extreme)
}

// 「正在过渡」的判据是时长 > 0：静止态的 transition-duration 是 0s（不是空串），
// 过渡结束后类被摘掉，读到的也是 0s。
function isTransitioning(frame: MotionFrame): boolean {
  return Number.parseFloat(frame.transformDuration) > 0
}

// 进场帧 = 连续的那一段「transform 时长 > 0」的帧。
function enteringFrames(frames: MotionFrame[]): MotionFrame[] {
  const first = frames.findIndex(isTransitioning)
  if (first < 0) return []
  let end = first
  while (end + 1 < frames.length && isTransitioning(frames[end + 1])) end += 1
  return frames.slice(first, end + 1)
}

type WidthSamplerWindow = Window & {
  __widths?: number[]
  __widthSampler?: number
}

async function startWidthSampler(page: Page, selector: string): Promise<void> {
  await page.evaluate((selector) => {
    const state = window as WidthSamplerWindow
    if (state.__widthSampler !== undefined) cancelAnimationFrame(state.__widthSampler)
    state.__widths = []
    const tick = () => {
      const element = document.querySelector(selector)
      if (element) state.__widths!.push(element.getBoundingClientRect().width)
      state.__widthSampler = requestAnimationFrame(tick)
    }
    tick()
  }, selector)
}

async function stopWidthSampler(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const state = window as WidthSamplerWindow
    if (state.__widthSampler !== undefined) cancelAnimationFrame(state.__widthSampler)
    state.__widthSampler = undefined
    return state.__widths ?? []
  })
}

// 从 CSSOM 读 @keyframes 的起点值：keyframes 动画没有「过渡参数」可断言，
// 但 from 值本身就是位移量级，读规则比跑一遍动画再采样稳。
async function readKeyframes(page: Page, name: string): Promise<Array<{ keyText: string, opacity: string, transform: string }>> {
  return page.evaluate((name) => {
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList
      try {
        rules = sheet.cssRules
      } catch {
        continue
      }
      for (const rule of Array.from(rules)) {
        // 注意用 rule.type 而不是 instanceof：页面里拿到的规则来自样式表自己的 realm，
        // instanceof CSSKeyframesRule 在这里恒为 false（踩过一次，读回来永远是空数组）。
        if (rule.type === CSSRule.KEYFRAMES_RULE && (rule as CSSKeyframesRule).name === name) {
          return Array.from((rule as CSSKeyframesRule).cssRules).map((keyframe) => {
            const style = (keyframe as CSSKeyframeRule).style
            return { keyText: keyframe.keyText, opacity: style.opacity, transform: style.transform }
          })
        }
      }
    }
    return []
  }, name)
}
test.describe('位移放大与弹簧落地（票 07）', () => {
  test.describe('进场与退场的计算样式', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto('/')
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
        .not.toBe('rgba(0, 0, 0, 0)')
    })

    for (const testCase of motionEnterCases) {
      test(testCase.name + ' 的进场位移与缩放落在规格量级，弹簧档位正确', async ({ page }) => {
        const reading = await readMotionState(page, testCase.html, testCase.target)
        expect(reading.properties, testCase.name + ' 的过渡属性应显式列出 opacity 与 transform').toBe('opacity, transform')
        expect(reading.translateY, testCase.name + ' 的进场位移').toBeCloseTo(testCase.translateY, 1)
        expect(reading.scale, testCase.name + ' 的进场缩放').toBeCloseTo(testCase.scale, 2)
        expect(reading.opacity, testCase.name + ' 的进场起点应完全透明').toBe(0)
        if (testCase.springDurationToken) {
          expect(reading.transformTiming.startsWith('linear('), testCase.name + ' 的 transform 应走弹簧（linear(...)）').toBe(true)
          await expectDurationEqualsToken(
            page,
            reading.transformDuration,
            testCase.springDurationToken,
            testCase.name + ' 的弹簧时长应取共享 token',
          )
        } else {
          expect(reading.transformTiming.startsWith('linear('), testCase.name + ' 是高频面，不应套弹簧').toBe(false)
        }
      })
    }

    for (const testCase of motionLeaveCases) {
      test(testCase.name + ' 的退场沿进入方向返回，且不套弹簧', async ({ page }) => {
        const reading = await readMotionState(page, testCase.html, testCase.target)
        expect(reading.properties).toBe('opacity, transform')
        expect(reading.translateY, testCase.name + ' 的退场终点应与进场起点同值（沿进入方向返回）').toBeCloseTo(testCase.translateY, 1)
        expect(reading.scale).toBeCloseTo(testCase.scale, 2)
        expect(reading.opacity, testCase.name + ' 的退场终点应完全透明').toBe(0)
        expect(reading.transformTiming.startsWith('linear('), testCase.name + ' 的退场不应套弹簧').toBe(false)
        expect(reading.transformTiming, testCase.name + ' 的退场曲线应取 ' + testCase.timingToken).toBe(await readTimingTokenValue(page, testCase.timingToken))
        await expectDurationEqualsToken(page, reading.transformDuration, testCase.durationToken, testCase.name + ' 的退场时长应取共享 token')
        if (testCase.shorterThanToken) {
          expect(
            parseDurationMs(reading.transformDuration),
            testCase.name + ' 的退场应比进场快（外部可观察的节奏关系）',
          ).toBeLessThan(await readDurationTokenMs(page, testCase.shorterThanToken))
        }
      })
    }

    test('每个套弹簧的面：位移 × 过冲率 ≤ 4px（过冲的绝对像素封顶）', async ({ page }) => {
      // 过冲率直接从 tokens.css 的曲线里取峰值，不在这里抄一份数值：
      // 以后有人手改曲线，这条会跟着变。
      const peaks = await page.evaluate(() => {
        const peak = (name: string) => {
          const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
          return Math.max(...value.slice('linear('.length, -1).split(',').map((sample) => Number(sample.trim())))
        }
        return {
          subtle: peak('--motion-spring-subtle'),
          snappy: peak('--motion-spring-snappy'),
          bouncy: peak('--motion-spring-bouncy'),
        }
      })
      const faces = [
        { name: '锚定浮层', displacement: 8, tier: 'snappy' as const },
        { name: '居中弹层', displacement: 16, tier: 'snappy' as const },
        { name: 'Toast', displacement: 12, tier: 'snappy' as const },
        { name: '戳一下提示（强调动作）', displacement: 12, tier: 'bouncy' as const },
        { name: '普通列表', displacement: 8, tier: 'snappy' as const },
        { name: '成员栏（264px）', displacement: 264, tier: 'subtle' as const },
      ]
      for (const face of faces) {
        const overshoot = face.displacement * (peaks[face.tier] - 1)
        expect(overshoot, face.name + ' 的过冲应 ≤ 4px（' + face.displacement + ' × ' + face.tier + '）').toBeLessThanOrEqual(4)
      }
      // 反向钉一条：264px 的成员栏换成 snappy 就是 21.9px —— 大位移面只能 subtle 的原因。
      expect(264 * (peaks.snappy - 1)).toBeGreaterThan(4)
    })
  })
  test.describe('真实进场采样（逐帧读 transform 矩阵）', () => {
    // 计算样式与 CSSOM 断言都要先有样式表；依赖登录的用例随后自己再 loginMotionShell。
    test.beforeEach(async ({ page }) => {
      await page.goto('/')
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
        .not.toBe('rgba(0, 0, 0, 0)')
    })

    test('锚定浮层：进场首帧 8px / 96%，过冲 ≤ 4px，退场不套弹簧', async ({ page, isMobile }) => {
      test.skip(isMobile, '账户菜单只在桌面布局可达')
      await loginMotionShell(page)
      await startMotionSampler(page, '#account-menu')
      await page.getByTitle('用户账户').click()
      await expect(page.locator('#account-menu')).toBeVisible()
      await page.waitForTimeout(600)
      const frames = enteringFrames(await stopMotionSampler(page))
      expect(frames.length, '应采到进场帧').toBeGreaterThan(2)
      const peak = Math.max(...frames.map((frame) => Math.abs(frame.translateY)))
      // 5px（旧值）会被这条挡下：那是「读不出来」的量级。
      expect(peak, '进场位移峰值应到 8px').toBeGreaterThan(7)
      expect(peak, '进场位移不应超过规格量级').toBeLessThanOrEqual(8.5)
      const minScale = Math.min(...frames.map((frame) => frame.scale))
      expect(minScale, '进场首帧应缩到 96%').toBeLessThanOrEqual(0.965)
      expect(minScale, '缩放不应低于规格量级').toBeGreaterThanOrEqual(0.95)
      expect(overshootPx(frames), '整段进场的过冲应 ≤ 4px').toBeLessThanOrEqual(4)
      expect(frames[0].transformTiming.startsWith('linear('), '进场的 transform 应走弹簧').toBe(true)
      await expectDurationEqualsToken(page, frames[0].transformDuration, '--motion-dur-spring-snappy', '进场 transform 的弹簧时长应取共享 token')

      // 退场：同一组 from/to 值，但走 exit 档 + --motion-exit-ease，一个弹簧都不能有。
      await startMotionSampler(page, '#account-menu')
      await page.getByTitle('用户账户').click()
      await page.waitForTimeout(300)
      const leaving = (await stopMotionSampler(page)).filter(isTransitioning)
      expect(leaving.length, '应采到退场帧').toBeGreaterThan(0)
      expect(leaving.every((frame) => !frame.transformTiming.startsWith('linear(')), '退场不应套弹簧').toBe(true)
      expect(leaving[0].transformTiming, '退场曲线应取 --motion-exit-ease').toBe(await readTimingTokenValue(page, '--motion-exit-ease'))
      await expectDurationEqualsToken(page, leaving[0].transformDuration, '--motion-exit-float', '退场时长应取 exit 的共享 token')
    })

    test('居中弹层：进场首帧 16px / 96%，过冲 ≤ 4px', async ({ page, isMobile }) => {
      test.skip(isMobile, '用户设置入口在桌面布局上')
      await loginMotionShell(page)
      await startMotionSampler(page, '.modal-backdrop', '.settings-panel')
      await page.getByTitle('用户设置').click()
      await expect(page.getByRole('dialog', { name: '用户设置' })).toBeVisible()
      await page.waitForTimeout(700)
      const frames = enteringFrames(await stopMotionSampler(page))
      expect(frames.length, '应采到进场帧').toBeGreaterThan(3)
      const peak = Math.max(...frames.map((frame) => Math.abs(frame.translateY)))
      expect(peak, '进场位移峰值应到 16px').toBeGreaterThan(14)
      expect(peak, '进场位移不应超过规格量级').toBeLessThanOrEqual(17)
      const minScale = Math.min(...frames.map((frame) => frame.scale))
      expect(minScale, '面板进场应缩到 96%').toBeLessThanOrEqual(0.965)
      expect(overshootPx(frames), '16px × 8.3% = 1.33px，实测过冲应 ≤ 4px').toBeLessThanOrEqual(4)
      expect(frames[0].transformTiming.startsWith('linear('), '面板进场的 transform 应走弹簧').toBe(true)
    })

    test('Toast：进场首帧 12px / 96%，过冲 ≤ 4px', async ({ page, isMobile }) => {
      test.skip(isMobile, '频道右键菜单只在桌面布局可达')
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
      await loginMotionShell(page)
      await startMotionSampler(page, '.action-toast')
      await showCopyToast(page)
      await expect(page.locator('.action-toast')).toHaveCount(1)
      await page.waitForTimeout(700)
      const frames = enteringFrames(await stopMotionSampler(page))
      expect(frames.length, '应采到进场帧').toBeGreaterThan(2)
      const peak = Math.max(...frames.map((frame) => Math.abs(frame.translateY)))
      expect(peak, '进场位移峰值应到 12px').toBeGreaterThan(10)
      expect(peak, '进场位移不应超过规格量级').toBeLessThanOrEqual(12.6)
      const minScale = Math.min(...frames.map((frame) => frame.scale))
      expect(minScale, 'Toast 进场应缩到 96%').toBeLessThanOrEqual(0.965)
      expect(overshootPx(frames), '12px × 8.3% = 1.0px，实测过冲应 ≤ 4px').toBeLessThanOrEqual(4)
      await expectDurationEqualsToken(page, frames[0].transformDuration, '--motion-dur-spring-snappy', '进场 transform 的弹簧时长应取共享 token')
    })

    test('成员栏（264px）：展开走 subtle 弹簧，实测过冲 ≤ 4px；收起是退场，不套弹簧', async ({ page, isMobile }) => {
      test.skip(isMobile, '264px 的成员栏列只在桌面布局存在')
      await loginMotionShell(page)
      const shell = page.locator('.app-shell')
      const toggle = page.locator('.member-toggle')
      await expect(toggle).toBeVisible()

      const readShellTransition = () => shell.evaluate((element) => {
        const style = getComputedStyle(element)
        return { duration: style.transitionDuration.split(',')[0].trim(), timing: style.transitionTimingFunction.split(',')[0].trim() }
      })

      // 展开态（类不在）读到的就是进场那一路：264px 的大位移面，只允许 subtle。
      const expand = await readShellTransition()
      expect(expand.timing.startsWith('linear('), '成员栏展开应走弹簧').toBe(true)
      await expectDurationEqualsToken(page, expand.duration, '--motion-dur-spring-subtle', '264px 大位移面只能用 subtle 的共享 token')

      await toggle.click()
      await expect(page.locator('.app-shell.members-collapsed')).toHaveCount(1)
      await page.waitForTimeout(500)
      const collapse = await readShellTransition()
      expect(collapse.timing.startsWith('linear('), '收起是退场，不套弹簧').toBe(false)
      await expectDurationEqualsToken(page, collapse.duration, '--motion-exit-spatial', '收起是退场，时长应取 exit 的共享 token')
      expect(parseDurationMs(collapse.duration), '收起应比展开快（外部可观察的节奏关系）').toBeLessThan(parseDurationMs(expand.duration))

      // 展开过程逐帧量宽度：264px 的轨道只允许 subtle 的 3.96px 过冲。
      await startWidthSampler(page, '.app-shell > .member-list')
      await toggle.click()
      await expect(page.locator('.app-shell.members-collapsed')).toHaveCount(0)
      await page.waitForTimeout(700)
      const widths = await stopWidthSampler(page)
      const settled = widths[widths.length - 1]
      const peak = Math.max(...widths)
      expect(settled, '成员栏展开后应回到 264px').toBeCloseTo(264, 0)
      expect(peak - 264, '展开过冲应 ≤ 4px（264 × 1.5% = 3.96px）').toBeLessThanOrEqual(4)
      expect(peak - 264, '展开应真有弹簧过冲，否则等于没套弹簧').toBeGreaterThan(0.5)
    })

    test('内容切换：100ms 预算不变，位移放大到 8px 且换成 snappy 曲线', async ({ page }) => {
      const frames = await readKeyframes(page, 'motion-content-in')
      const from = frames.find((frame) => frame.keyText === 'from') ?? frames[0]
      expect(from, '应能读到 motion-content-in 的起点帧').toBeDefined()
      expect(from.transform, '内容切换的进场位移').toBe('translateY(8px)')
      expect(from.opacity).toBe('0')
      const animation = await page.evaluate(() => {
        const host = document.createElement('div')
        host.style.cssText = 'position: fixed; left: 0; top: 0; z-index: -1; pointer-events: none'
        host.innerHTML = '<section class="motion-content-in">内容</section>'
        document.body.append(host)
        const style = getComputedStyle(host.firstElementChild!)
        const reading = { name: style.animationName, duration: style.animationDuration, timing: style.animationTimingFunction }
        host.remove()
        return reading
      })
      expect(animation.name).toBe('motion-content-in')
      await expectDurationEqualsToken(page, animation.duration, '--motion-instant', '内容切换的时长应取 --motion-instant（设计文档「内容切换」节）')
      expect(animation.timing.startsWith('linear('), '小位移面用 snappy 曲线').toBe(true)
    })

    test('实时消息：仍是 4px 且不套弹簧（高频例外）', async ({ page }) => {
      const frames = await readKeyframes(page, 'motion-message-in')
      const from = frames.find((frame) => frame.keyText === 'from') ?? frames[0]
      expect(from, '应能读到 motion-message-in 的起点帧').toBeDefined()
      expect(from.transform, '实时消息的进场位移必须保持 4px').toBe('translateY(4px)')
      const animation = await page.evaluate(() => {
        const host = document.createElement('div')
        host.style.cssText = 'position: fixed; left: 0; top: 0; z-index: -1; pointer-events: none'
        host.innerHTML = '<div class="virtual-message-row live-message"><div class="message-row">消息</div></div>'
        document.body.append(host)
        const row = host.querySelector('.message-row')!
        const style = getComputedStyle(row)
        const reading = { name: style.animationName, duration: style.animationDuration, timing: style.animationTimingFunction }
        host.remove()
        return reading
      })
      expect(animation.name).toBe('motion-message-in')
      await expectDurationEqualsToken(page, animation.duration, '--motion-float', '实时消息的时长应取 --motion-float')
      expect(animation.timing.startsWith('linear('), '高频面不套弹簧').toBe(false)
    })

    test('抽屉：位移是元素宽度的 100%，subtle 也会超 4px 封顶，所以不套弹簧', async ({ page }) => {
      // 成员抽屉宽 min(300px, 86vw)（Pixel 7 上实测 300px）：300 × 1.5% = 4.5px > 4px，
      // 三档里最小的 subtle 也超封顶，因此抽屉保持无过冲缓动。桌面 264px 的成员栏才用 subtle。
      const animation = await page.evaluate(() => {
        const host = document.createElement('div')
        host.style.cssText = 'position: fixed; left: 0; top: 0; z-index: -1; pointer-events: none'
        host.innerHTML = '<div class="drawer-scrim member-scrim motion-scrim-static motion-drawer-right-static"><div class="member-list drawer">名单</div></div>'
        document.body.append(host)
        const list = host.querySelector('.member-list')!
        const style = getComputedStyle(list)
        const reading = { name: style.animationName, duration: style.animationDuration, timing: style.animationTimingFunction, width: list.getBoundingClientRect().width }
        host.remove()
        return reading
      })
      expect(animation.name).toBe('motion-drawer-right-static-in')
      expect(animation.timing.startsWith('linear('), '抽屉不套弹簧（300px 时 subtle 也超 4px）').toBe(false)
      // 生产构建会把它压成 ".22s"，dev server 是 "0.22s"：比毫秒数，不比字符串。
      await expectDurationEqualsToken(page, animation.duration, '--motion-spatial', '抽屉的时长应取 --motion-spatial')
      const frames = await readKeyframes(page, 'motion-drawer-right-static-in')
      const from = frames.find((frame) => frame.keyText === 'from') ?? frames[0]
      // 压缩器会把 translateX(100%) 改写成等价的 translate(100%)，两者都是「整宽右移」。
      // 断言语义（X 方向整宽）而不是某一种写法。
      expect(from.transform, '抽屉整宽滑入').toMatch(/^translate(X|3d)?\(100%(, 0)?(%|px)?(, 0)?\)$|^translate\(100%\)$/)
    })
  })
})

// ── 快速切换吸附（票 08）────────────────────────────────────────────────────
//
// 规格：200ms 内二次切换 → 把过渡时长设为 0，直接给终态；只吸附位移与缩放，
// 不吸附透明度；判据用过渡结束的时间戳，不轮询。
//
// 实现（src/utils/motion-snap.ts）没有把 transition-duration 改成 0——那会把透明度
// 一起归零。它听过渡事件（transitionrun/start/end/cancel）给每个「动效面」记时钟，
// 键取元素上的 motion-* 过渡类（Vue 每次开关都新建节点，按元素记永远读不到上一次）；
// 二次切换的那一次 transitionrun 里对正在跑的 transform 过渡调用 Animation.finish()，
// 于是位移/缩放当场到终点，而透明度那条过渡自始至终没被碰过。
//
// 断言口径与全文一致：只断言外部可观察行为——过渡的实际寿命（声明了完整时长却一两帧
// 就结束 = 吸附）、透明度有没有仍在过渡、终态与最后一次点击是否一致；不读 Vue 的过渡类，
// 也不抄具体时长数值。逐帧采样那套旧探针（会读 enter/leave 过渡类）已零引用，整段删除。

// 过渡的「寿命」记录器：每一条位移/缩放过渡从真正开始到有结局，实际跑了多久。
//
// 为什么不用逐帧采样判断：吸附的观感是「位移一帧到位」，可逐帧采样会在
// Vue 的交接处（旧元素退场、新元素进场）采到上一段弹簧的尾巴——那是采样口径的
// 边界，不是产品行为。过渡自己的生命周期没有这个问题：
//  · 完整播放：寿命 ≈ 声明的时长（405ms / 120ms）；
//  · 吸附：寿命 ≈ 一帧（16ms），而声明的时长仍是 405ms / 120ms（类没变，只是被
//    Animation.finish() 推到了终点）。
// 这两个数字差一个数量级，是「过渡时长被设为 0」最直接的证据。
type TransitionTrace = {
  property: string
  direction: 'enter' | 'leave'
  declaredMs: number
  lifetimeMs: number
  outcome: 'end' | 'cancel'
}

type TraceOpenEntry = { startedAt: number; declaredMs: number; direction: 'enter' | 'leave' }

type TraceWindow = Window & {
  __traces?: TransitionTrace[]
  __traceOpen?: Map<Element, Record<string, TraceOpenEntry>>
  __traceInstalled?: boolean
  __traceSelector?: string
}

// 装记录器（每个页面只装一次），并清空到此刻为止的记录。
// 监听器要在事件发生的此刻读 window 上的那张表，不能捕获一份闭包副本——否则重装一次
// 就多一层监听，各自往自己的表里写，判定全乱。
async function startTransitionRecorder(page: Page, selector: string): Promise<void> {
  await page.evaluate((selector) => {
    const state = window as TraceWindow
    state.__traces = []
    state.__traceOpen = new Map()
    state.__traceSelector = selector
    const readDeclared = (element: Element, property: string) => {
      const style = getComputedStyle(element)
      const properties = style.transitionProperty.split(',').map((name) => name.trim())
      const durations = style.transitionDuration.split(',').map((name) => name.trim())
      const index = Math.max(properties.indexOf(property), 0)
      const raw = durations[index % Math.max(durations.length, 1)] ?? '0s'
      const value = Number.parseFloat(raw)
      if (!Number.isFinite(value)) return 0
      return raw.endsWith('ms') ? value : value * 1000
    }
    const onEvent = (type: string) => (event: Event) => {
      const target = event.target
      if (!(target instanceof Element) || !target.matches(state.__traceSelector ?? selector)) return
      const property = (event as TransitionEvent).propertyName
      if (property !== 'transform' && property !== 'opacity') return
      const open = state.__traceOpen ?? (state.__traceOpen = new Map())
      const store = open.get(target) ?? {}
      open.set(target, store)
      if (type === 'transitionstart') {
        store[property] = {
          startedAt: performance.now(),
          declaredMs: readDeclared(target, property),
          // 方向用「还接不接点击」判断：退场规则把 pointer-events 设为 none。不读 Vue 的过渡类。
          direction: getComputedStyle(target).pointerEvents === 'none' ? 'leave' : 'enter',
        }
        return
      }
      if (type !== 'transitionend' && type !== 'transitioncancel') return
      const started = store[property]
      if (started === undefined) return
      delete store[property]
      ;(state.__traces ?? (state.__traces = [])).push({
        property,
        direction: started.direction,
        declaredMs: Math.round(started.declaredMs),
        lifetimeMs: Math.round(performance.now() - started.startedAt),
        outcome: type === 'transitionend' ? 'end' : 'cancel',
      })
    }
    if (state.__traceInstalled === true) return
    state.__traceInstalled = true
    for (const type of ['transitionstart', 'transitionend', 'transitioncancel']) {
      document.addEventListener(type, onEvent(type), true)
    }
  }, selector)
}

async function resetTransitionRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as TraceWindow
    state.__traces = []
    state.__traceOpen?.clear()
  })
}

async function collectTraces(page: Page): Promise<TransitionTrace[]> {
  return page.evaluate(() => (window as TraceWindow).__traces ?? [])
}

// 位移过渡被吸附的指纹：声明了完整时长，却在一两帧内就结束。
function snappedTransforms(traces: TransitionTrace[]): TransitionTrace[] {
  return traces.filter((trace) => trace.property === 'transform' && trace.lifetimeMs <= 60)
}

function fullTransforms(traces: TransitionTrace[]): TransitionTrace[] {
  return traces.filter((trace) => trace.property === 'transform' && trace.lifetimeMs > 60)
}

test.describe('快速切换吸附（票 08）', () => {
  test.beforeEach(async ({ page }) => {
    await loginMotionShell(page)
    await expect(page.locator('#account-menu')).toHaveCount(0)
    // 冷启动：让上一次动效的残留时间戳冷掉，避免用例之间互相污染。
    await page.waitForTimeout(300)
    await startTransitionRecorder(page, '#account-menu')
  })

  test('快速连点开关十次：位移一帧到位，透明度照常过渡，终态与最后一次点击一致', async ({ page, isMobile }) => {
    test.skip(isMobile, '账户菜单入口只在桌面布局的账户按钮上')

    const trigger = page.getByTitle('用户账户')
    // 每两次点击之间等 30ms：远小于 405ms 的弹簧时长，正是规格里「200ms 内二次切换」。
    for (let index = 0; index < 10; index += 1) {
      await trigger.click()
      await page.waitForTimeout(30)
    }
    await page.waitForTimeout(300)
    const traces = await collectTraces(page)
    const transforms = traces.filter((trace) => trace.property === 'transform')
    expect(transforms.length, '十次切换应采到多条位移过渡').toBeGreaterThanOrEqual(8)
    const springMs = await readDurationTokenMs(page, '--motion-dur-spring-snappy')
    const exitMs = await readDurationTokenMs(page, '--motion-exit-float')

    // 冷启动的第一次打开没有时间戳，按规格必须完整播放——它是「吸附没有误伤正常时长」的对照。
    const first = transforms[0]
    expect(first.declaredMs, '第一次打开的位移过渡应声明完整弹簧时长').toBeCloseTo(springMs, 0)
    expect(first.lifetimeMs, '第一次打开是冷启动，应完整播放（寿命接近声明时长或被下一次点击打断）').toBeGreaterThan(60)

    // 之后每一次切换都吸附：声明的时长仍是进场弹簧 / 退场 exit 的 token 值，实际寿命只剩一两帧。
    const snapped = transforms.slice(1)
    expect(snapped.length, '十次点击应采到多次吸附').toBeGreaterThanOrEqual(6)
    for (const trace of snapped) {
      expect(trace.declaredMs, '吸附不改类，声明的时长仍是共享 token 的值').toBeCloseTo(trace.direction === 'enter' ? springMs : exitMs, 0)
      expect(trace.lifetimeMs, `位移应一帧到位（实际 ${trace.lifetimeMs}ms / 声明 ${trace.declaredMs}ms）`).toBeLessThanOrEqual(60)
    }

    // 透明度不吸附：整段里没有任何一条透明度过渡是「声明了 120/160ms 却几乎没跑」。
    const opacities = traces.filter((trace) => trace.property === 'opacity')
    expect(opacities.length, '十次切换应采到多条透明度过渡').toBeGreaterThanOrEqual(5)
    for (const trace of opacities) {
      expect(trace.lifetimeMs, `透明度必须继续过渡（实际 ${trace.lifetimeMs}ms / 声明 ${trace.declaredMs}ms）`).toBeGreaterThanOrEqual(60)
    }

    // 终态与最后一次点击一致：十次是偶数 → 关闭。
    await expect(page.locator('#account-menu')).toHaveCount(0, { timeout: 3_000 })
    // 再多点一次：终态必须翻过来，而且立刻就是终态几何。
    await resetTransitionRecorder(page)
    await trigger.click()
    await expect(page.locator('#account-menu')).toHaveCount(1)
    await expect
      .poll(() => page.evaluate(() => {
        const element = document.querySelector('#account-menu')
        if (!element) return 'missing'
        const style = getComputedStyle(element)
        const matrix = style.transform === 'none' ? new DOMMatrix() : new DOMMatrix(style.transform)
        return `${matrix.m42.toFixed(2)}|${matrix.m11.toFixed(2)}`
      }), { message: '最后一次点击后应立刻是终态几何（位移 0px、缩放 100%）' })
      .toBe('0.00|1.00')
    await trigger.click()
    await expect(page.locator('#account-menu')).toHaveCount(0, { timeout: 3_000 })
  })

  test('慢速开关：间隔超过 200ms，弹簧完整播放，没有被误吸附', async ({ page, isMobile }) => {
    test.skip(isMobile, '账户菜单入口只在桌面布局的账户按钮上')
    const springMs = await readDurationTokenMs(page, '--motion-dur-spring-snappy')

    const trigger = page.getByTitle('用户账户')
    for (let round = 0; round < 3; round += 1) {
      await resetTransitionRecorder(page)
      await trigger.click()
      await page.waitForTimeout(700)

      const traces = await collectTraces(page)
      const enter = traces.find((trace) => trace.property === 'transform' && trace.direction === 'enter')
      expect(enter, `第 ${round + 1} 次打开应采到进场位移过渡`).toBeDefined()
      expect(enter!.declaredMs, `第 ${round + 1} 次打开的位移过渡应声明完整弹簧时长`).toBeCloseTo(springMs, 0)
      expect(
        enter!.lifetimeMs,
        `第 ${round + 1} 次打开应完整播放（实际 ${enter!.lifetimeMs}ms / 声明 ${enter!.declaredMs}ms）`,
      ).toBeGreaterThan(enter!.declaredMs * 0.6)
      expect(snappedTransforms(traces), `第 ${round + 1} 次打开不该出现被吸附的位移过渡`).toEqual([])

      await expect
        .poll(() => page.evaluate(() => {
          const element = document.querySelector('#account-menu')
          if (!element) return 'missing'
          const style = getComputedStyle(element)
          const matrix = style.transform === 'none' ? new DOMMatrix() : new DOMMatrix(style.transform)
          return `${matrix.m42.toFixed(2)}|${matrix.m11.toFixed(2)}|${Number.parseFloat(style.opacity).toFixed(2)}`
        }), { message: `第 ${round + 1} 次打开应停在终态几何` })
        .toBe('0.00|1.00|1.00')

      await trigger.click()
      await page.waitForTimeout(700)
      await expect(page.locator('#account-menu')).toHaveCount(0)
    }
  })

  test('窗口两侧对照：间隔 700ms 完整播放，间隔 60ms 吸附', async ({ page, isMobile }) => {
    test.skip(isMobile, '账户菜单入口只在桌面布局的账户按钮上')

    const trigger = page.getByTitle('用户账户')

    // 窗口外：上一段位移动效已经结束 700ms，这次打开必须完整播放。
    await resetTransitionRecorder(page)
    await trigger.click()
    await page.waitForTimeout(700)
    const slowTraces = await collectTraces(page)
    const slow = slowTraces.find((trace) => trace.property === 'transform' && trace.direction === 'enter')
    expect(slow, '应采到慢速打开的进场位移过渡').toBeDefined()
    expect(slow!.lifetimeMs, `间隔 >200ms 应完整播放（实际 ${slow!.lifetimeMs}ms）`).toBeGreaterThan(slow!.declaredMs * 0.6)

    // 窗口内：关掉后只等 60ms 就重新打开——这时退场（120ms）还没跑完，
    // 正是规格说的「周期小于时长」。不去等元素 detach：那要等退场跑完，
    // 中间还夹着断言轮询与点击自身的耗时，很容易把间隔推过 200ms，测的就不是窗口内了。
    await trigger.click()
    await page.waitForTimeout(60)
    await resetTransitionRecorder(page)
    await trigger.click()
    await page.waitForTimeout(700)
    const fastTraces = await collectTraces(page)
    const fast = fastTraces.find((trace) => trace.property === 'transform' && trace.direction === 'enter')
    expect(fast, '应采到快速打开的进场位移过渡').toBeDefined()
    const springMs = await readDurationTokenMs(page, '--motion-dur-spring-snappy')
    expect(fast!.declaredMs, '快速打开仍声明完整弹簧时长（吸附不改类）').toBeCloseTo(springMs, 0)
    expect(fast!.lifetimeMs, `间隔 <200ms 应吸附：位移一帧到位（实际 ${fast!.lifetimeMs}ms）`).toBeLessThanOrEqual(60)
    // 透明度不受影响：同一次打开里它照常跑满。
    const fastOpacity = fastTraces.find((trace) => trace.property === 'opacity' && trace.direction === 'enter')
    expect(fastOpacity, '应采到快速打开的透明度过渡').toBeDefined()
    expect(fastOpacity!.lifetimeMs, `透明度不吸附，应继续过渡（实际 ${fastOpacity!.lifetimeMs}ms）`).toBeGreaterThan(fastOpacity!.declaredMs * 0.5)
  })

  // 规格 Further Notes 点名的失败模式：「最典型的打断点（过冲峰值）反而拿不到任何时长缩短」。
  // 纯 CSS 的 reversing shortening factor 对弹簧的过冲段无能为力，所以「吸附」必须由
  // 过渡结束时间戳兜住。这条用例专门在弹簧还在跑的中途二次切换：
  // 上一段的结束时刻在未来（now - previous 为负），判据必须把负值也当成窗口内。
  test('过渡还在跑时二次切换也吸附：弹簧中途关闭，退场位移一帧到位', async ({ page, isMobile }) => {
    test.skip(isMobile, '账户菜单入口只在桌面布局的账户按钮上')
    const trigger = page.getByTitle('用户账户')
    const springMs = await readDurationTokenMs(page, '--motion-dur-spring-snappy')
    const exitMs = await readDurationTokenMs(page, '--motion-exit-float')

    await resetTransitionRecorder(page)
    await trigger.click()
    // 100ms 时进场弹簧（405ms）刚跑完约四分之一，远未结束——正是「过渡还在跑」的打断。
    await page.waitForTimeout(100)
    await trigger.click()
    await page.waitForTimeout(400)

    const traces = await collectTraces(page)
    const entering = traces.find((trace) => trace.property === 'transform' && trace.direction === 'enter')
    expect(entering, '应采到被打断的进场位移过渡').toBeDefined()
    expect(entering!.lifetimeMs, '进场弹簧应被打断（证明切换真的发生在过渡中途）').toBeLessThan(springMs * 0.6)

    const leaving = traces.find((trace) => trace.property === 'transform' && trace.direction === 'leave')
    expect(leaving, '关闭时应采到退场位移过渡').toBeDefined()
    expect(leaving!.declaredMs, '退场仍声明完整的 exit 时长（吸附不改声明）').toBeCloseTo(exitMs, 0)
    expect(
      leaving!.lifetimeMs,
      `过渡还在跑时也应吸附：位移一帧到位，而不是跑满 120ms（实际 ${leaving!.lifetimeMs}ms / 声明 ${leaving!.declaredMs}ms）`,
    ).toBeLessThanOrEqual(60)
  })
})


// ── 减少动态效果（票 09）────────────────────────────────────────────────────
//
// 规格要求「整体替换」：三条弹簧 token 在 prefers-reduced-motion: reduce 下换成线性等价物，
// 位移与缩放全部取消，只保留 80ms 的透明度过渡。这一节是那套做法的外部证据——
// 不再逐条覆盖各动效，而是断言**所有动效面**都退化到同一档。
//
// 断言口径与全文一致：只读计算样式与几何，不截图、不言动画帧序。
// 命门是「逐帧采样 transform 必须是 none 或单位矩阵」：只要有一条位移漏网，
// 采样就会读到非单位矩阵。元素不在文档里的那一帧记为空串，不参与矩阵断言。
//
// 覆盖是**逐面**的，不抽样：弹层、锚定浮层、Toast、列表、成员栏、按压反馈各一条；
// 每个动效词条（进出场、-move、keyframes）都有一一对应的计算样式断言。

// 为什么用 page.emulateMedia 而不是文件级 test.use({ reducedMotion })：
// 本仓库的 project 用 devices[...] 铺了一层 use，test.use 的覆盖在这里实测不生效
// （matchMedia('(prefers-reduced-motion: reduce)').matches 读回 false），
// 而 emulateMedia 立刻生效。偏好必须在 goto 之前设好，否则首屏样式已经按正常动效算过了。
async function emulateReducedMotion(page: Page): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  // 自检：设不上就直接红，避免整节用例在「正常动效」下跑出假通过。
  const matches = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  if (!matches) throw new Error('reducedMotion 偏好没有生效')
}

// 单位矩阵：没有位移、没有缩放、没有旋转。`none` 与 `matrix(1, 0, 0, 1, 0, 0)` 是同一件事。
// 六个分量依次是 a b c d e f，单位矩阵只有 a 与 d 为 1（下标 0 与 3）。
function isIdentityTransform(value: string): boolean {
  if (value === 'none') return true
  const match = /^matrix\(([^)]+)\)$/.exec(value.trim())
  if (!match) return false
  const parts = match[1].split(',').map((part) => Number.parseFloat(part))
  return parts.length === 6 && parts.every((part, index) => Math.abs(part - (index === 0 || index === 3 ? 1 : 0)) < 1e-6)
}

// 逐帧采样一个元素的 transform 矩阵（进场从触发之前就开始采，退场从点击之后接着采）。
// 框架返回的是字符串矩阵：`none` 与单位矩阵都合法，其余一律不合规。
async function startTransformSampler(page: Page, selector: string): Promise<void> {
  await page.evaluate((selector) => {
    const state = window as TransformSamplerWindow
    if (state.__transformSampler !== undefined) cancelAnimationFrame(state.__transformSampler)
    state.__transformSamples = []
    const tick = () => {
      const element = document.querySelector(selector)
      state.__transformSamples!.push(element === null ? '' : getComputedStyle(element).transform)
      state.__transformSampler = requestAnimationFrame(tick)
    }
    tick()
  }, selector)
}

async function stopTransformSampler(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const state = window as TransformSamplerWindow
    if (state.__transformSampler !== undefined) cancelAnimationFrame(state.__transformSampler)
    state.__transformSampler = undefined
    // 空串是「这一帧元素不在文档里」的占位，不参与矩阵断言。
    return (state.__transformSamples ?? []).filter((value) => value !== '')
  })
}

type TransformSamplerWindow = Window & {
  __transformSamples?: string[]
  __transformSampler?: number
}

// 读一个「模拟 Vue 过渡态」探针的计算样式：把 Vue 会挂的类直接挂到真实类名的元素上。
// 探针不碰产品代码，测的是同一份 CSS。
type ReducedReading = {
  transform: string
  scale: string
  opacity: string
  transitionProperty: string
  transitionDuration: string
  animationName: string
  animationDuration: string
  animationTimingFunction: string
}

async function readReducedProbe(page: Page, html: string, targetSelector?: string): Promise<ReducedReading> {
  return page.evaluate(({ html, target }) => {
    const host = document.createElement('div')
    host.style.cssText = 'position: fixed; left: -9999px; top: 0'
    host.innerHTML = html
    document.body.append(host)
    const root = host.firstElementChild
    const element = target ? root?.querySelector(target) : root
    if (!element) throw new Error('探针里找不到 ' + (target ?? '根节点'))
    const style = getComputedStyle(element)
    const reading = {
      transform: style.transform,
      scale: style.scale,
      opacity: style.opacity,
      transitionProperty: style.transitionProperty,
      transitionDuration: style.transitionDuration,
      animationName: style.animationName,
      animationDuration: style.animationDuration,
      animationTimingFunction: style.animationTimingFunction,
    }
    host.remove()
    return reading
  }, { html, target: targetSelector ?? null })
}

// 动效词汇的每一档（进出场 / 移动 / 静态 keyframes / 按压）各一条探针。
// 这一张表就是「逐面覆盖」：每一行对应 motion.css 里的一组词条，不抽样。
type ReducedCase = {
  name: string
  html: string
  // 实际被动画的元素（弹层动的是里面的面板，不是根节点）。
  target?: string
  // 这一面是否带进场 keyframes（animation-name 非 none）。
  animation?: string
}

const reducedMotionCases: ReducedCase[] = [
  {
    name: '锚定浮层进场（.motion-popover）',
    html: '<div class="motion-popover motion-popover-enter-active motion-popover-enter-from">菜单</div>',
  },
  {
    name: '锚定浮层退场（.motion-popover）',
    html: '<div class="motion-popover motion-popover-leave-active motion-popover-leave-to">菜单</div>',
  },
  {
    name: '居中弹层进场（面板，动的是子节点）',
    html: '<div class="modal-backdrop motion-modal-enter-active motion-modal-enter-from"><section class="settings-panel">面板</section></div>',
    target: '.settings-panel',
  },
  {
    name: '居中弹层退场（面板）',
    html: '<div class="modal-backdrop motion-modal-leave-active motion-modal-leave-to"><section class="settings-panel">面板</section></div>',
    target: '.settings-panel',
  },
  {
    name: 'Toast 进场',
    html: '<div class="action-toast motion-toast-enter-active motion-toast-enter-from">提示</div>',
  },
  {
    name: 'Toast 退场',
    html: '<div class="action-toast motion-toast-leave-active motion-toast-leave-to">提示</div>',
  },
  {
    name: 'Toast 归位（-move，TransitionGroup 的 FLIP）',
    html: '<div class="action-toast motion-toast-move">提示</div>',
  },
  {
    name: '戳一下提示进场（强调动作 → bouncy 覆盖）',
    html: '<div class="poke-prompt-stack"><div class="poke-prompt motion-toast-enter-active motion-toast-enter-from">戳</div></div>',
    target: '.poke-prompt',
  },
  {
    name: '普通列表进场（.motion-list）',
    html: '<div class="motion-list-enter-active motion-list-enter-from">一行</div>',
  },
  {
    name: '普通列表退场（.motion-list）',
    html: '<div class="motion-list-leave-active motion-list-leave-to">一行</div>',
  },
  {
    name: '普通列表归位（-move）',
    html: '<div class="motion-list-move">一行</div>',
  },
  {
    name: '语音参与者列表进场（高频例外）',
    html: '<div class="motion-roster-enter-active motion-roster-enter-from">参与者</div>',
  },
  {
    name: '语音参与者列表退场（高频例外）',
    html: '<div class="motion-roster-leave-active motion-roster-leave-to">参与者</div>',
  },
  {
    name: '移动端成员抽屉（keyframes 位移）',
    html: '<div class="drawer-scrim member-scrim motion-scrim-static motion-drawer-right-static"><div class="member-list drawer">名单</div></div>',
    target: '.member-list',
    animation: 'motion-drawer-right-static-in',
  },
  {
    name: '抽屉遮罩（keyframes 淡入）',
    html: '<div class="drawer-scrim motion-scrim-static"></div>',
    animation: 'motion-scrim-static-in',
  },
  {
    name: '内容切换（.motion-content-in 进场）',
    html: '<div class="motion-content-in">内容</div>',
    animation: 'motion-content-in',
  },
  {
    name: '实时消息（高频例外）',
    html: '<div class="virtual-message-row live-message"><div class="message-row">消息</div></div>',
    target: '.message-row',
    animation: 'motion-message-in',
  },
]

test.describe('减少动态效果：整体替换（票 09）', () => {
  test.beforeEach(async ({ page }) => {
    await emulateReducedMotion(page)
    await page.goto('/')
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
      .not.toBe('rgba(0, 0, 0, 0)')
  })

  test('媒体查询确实生效（整节用例的证伪装置）', async ({ page }) => {
    // 这一条是自检：若 Playwright 的 emulateMedia 没接上，下面每条都会「看起来通过」——
    // 因为正常动效下探针的 transform 也不是 none，断言会红在别的消息上。
    // 这里直接问浏览器：reduce 偏好是否真的被报出来。
    const matches = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
    expect(matches, 'Playwright 应把 reducedMotion: reduce 传给渲染进程').toBe(true)
  })

  test('三条弹簧 token 被整体替换为线性等价物，本档时长收成同一档', async ({ page }) => {
    const tokens = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement)
      const read = (name: string) => style.getPropertyValue(name).trim()
      return {
        springs: ['subtle', 'snappy', 'bouncy'].map((tier) => read('--motion-spring-' + tier)),
        durations: ['subtle', 'snappy', 'bouncy'].map((tier) => read('--motion-dur-spring-' + tier)),
        universe: ['--motion-instant', '--motion-float', '--motion-spatial', '--motion-exit-float', '--motion-exit-spatial'].map(read),
      }
    })

    for (const [index, value] of tokens.springs.entries()) {
      const tier = ['subtle', 'snappy', 'bouncy'][index]
      // 整体替换的判据：不再是那条 40 点的弹簧曲线。
      expect(value, '--motion-spring-' + tier + ' 应换成线性等价物').toBe('linear(0, 1)')
    }
    // 「整体替换」的外部证据是「所有时长收成同一档」，而不是某个具体毫秒数：
    // 只改 token 调参不该红；有一条面漏了替换、还留着 390–520ms，这里就会红。
    const durationMs = [...tokens.durations, ...tokens.universe].map(parseDurationMs)
    expect(durationMs.every((value) => Number.isFinite(value) && value > 0), '本档每个时长 token 都应可读且为正').toBe(true)
    expect(new Set(durationMs).size, '整体替换：本档所有动效时长应收成同一档').toBe(1)
    expect(Math.max(...durationMs), '本档时长应极短（只保留透明度过渡）').toBeLessThanOrEqual(100)
  })

  for (const testCase of reducedMotionCases) {
    test(testCase.name + '：无位移、无缩放，只过渡透明度', async ({ page }) => {
      const reading = await readReducedProbe(page, testCase.html, testCase.target)
      // 本档所有时长 token 都收成同一档；元素的时长必须等于这一档，而不是某个抄死的毫秒数。
      const reducedMs = await readDurationTokenMs(page, '--motion-float')
      expect(isIdentityTransform(reading.transform), testCase.name + ' 的 transform 应回落到单位矩阵，实测 ' + reading.transform).toBe(true)
      // scale 用独立的 CSS 属性写时（按压缩放）不体现在 transform 里，要单独读。
      expect(['none', '1'], testCase.name + ' 不应带缩放，实测 ' + reading.scale).toContain(reading.scale)
      if (testCase.animation) {
        // keyframes 驱动的面（内容切换、实时消息、抽屉、遮罩）根本不走 transition：
        // 它们的「唯一保留的动效」是那段极短的淡入，起点已经由同名重写清掉位移。
        expect(reading.animationName, testCase.name + ' 应仍由同名 keyframes 驱动').toBe(testCase.animation)
        expect(parseDurationMs(reading.animationDuration), testCase.name + ' 的 keyframes 时长应取本档共享 token').toBeCloseTo(reducedMs, 0)
        // 没有声明任何位移过渡：duration 全是 0s（UA 默认的 all 并不会过渡任何东西）。
        expect(
          reading.transitionDuration.split(',').map((value) => value.trim()).every((value) => value === '0s'),
          testCase.name + ' 不应再有过渡，实测 ' + reading.transitionDuration,
        ).toBe(true)
      } else {
        // 透明度这条过渡必须还在：它是本档唯一保留的过渡。
        expect(reading.transitionProperty, testCase.name + ' 的过渡属性应收成 opacity').toBe('opacity')
        const durations = reading.transitionDuration.split(',').map((value) => parseDurationMs(value))
        expect(
          durations.every((value) => Math.abs(value - reducedMs) < 0.5),
          testCase.name + ' 的过渡时长应取本档共享 token，实测 ' + reading.transitionDuration,
        ).toBe(true)
      }
    })
  }

  test('keyframes 的起点里不再有位移（同名重写生效）', async ({ page }) => {
    // 带 translateY / translateX 的四组 keyframes 在 reduce 档都被同名重写成只淡入。
    // 读 CSSOM 的 from 帧——这是「起点归零」对 keyframes 生效的唯一字节级证据。
    const frames = await page.evaluate(() => {
      const wanted = ['motion-content-in', 'motion-message-in', 'motion-scrim-static-in', 'motion-drawer-right-static-in']
      const reading: Record<string, { transform: string, opacity: string }> = {}
      // 必须下钻 @media：减少动态效果下的同名 keyframes 就写在 media 块里，
      // 只扫顶层规则会读到默认那一份，断言就会「看起来红得莫名其妙」。
      const visit = (rules: CSSRuleList) => {
        for (const rule of Array.from(rules)) {
          // 注意用 rule.type 而不是 instanceof：跨 realm 的 instanceof 恒为 false。
          if (rule.type === CSSRule.MEDIA_RULE) {
            visit((rule as CSSMediaRule).cssRules)
            continue
          }
          if (rule.type !== CSSRule.KEYFRAMES_RULE) continue
          const keyframes = rule as CSSKeyframesRule
          if (!wanted.includes(keyframes.name)) continue
          const first = keyframes.cssRules[0] as CSSKeyframeRule
          // 同名 keyframes 后定义的胜出：最后遍历到的那一份就是生效的那份。
          reading[keyframes.name] = { transform: first.style.transform, opacity: first.style.opacity }
        }
      }
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          visit(sheet.cssRules)
        } catch {
          continue
        }
      }
      return reading
    })

    for (const name of ['motion-content-in', 'motion-message-in', 'motion-scrim-static-in', 'motion-drawer-right-static-in']) {
      const frame = frames[name]
      expect(frame, '应能读到 ' + name + ' 的起点帧').toBeDefined()
      expect(frame.transform, name + ' 的起点不应再有位移').toBe('')
      expect(frame.opacity, name + ' 的起点应仍是透明').toBe('0')
    }
  })

  test('加载指示不再旋转，退化为低频明暗变化', async ({ page }) => {
    const spin = await readReducedProbe(page, '<span class="spin">加载</span>')
    expect(spin.animationName, '.spin 不应再跑旋转关键帧').not.toBe('spin')
    expect(spin.animationName, '.spin 应换成明暗关键帧').toBe('motion-pulse')
    // 低频：一轮不短于 1s，不是持续旋转。具体毫秒数属于调参，不在这里钉死。
    expect(parseDurationMs(spin.animationDuration), '.spin 的明暗变化应是低频').toBeGreaterThan(1000)
    // 明暗的幅度靠 opacity 在两个值之间走，而不是 transform: rotate。
    const pulse = await page.evaluate(() => {
      for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList
        try {
          rules = sheet.cssRules
        } catch {
          continue
        }
        for (const rule of Array.from(rules)) {
          if (rule.type !== CSSRule.KEYFRAMES_RULE) continue
          const keyframes = rule as CSSKeyframesRule
          if (keyframes.name !== 'motion-pulse') continue
          return Array.from(keyframes.cssRules).map((frame) => {
            const style = (frame as CSSKeyframeRule).style
            return { keyText: (frame as CSSKeyframeRule).keyText, opacity: style.opacity, transform: style.transform }
          })
        }
      }
      return []
    })
    expect(pulse.length, '应能读到 motion-pulse 的关键帧').toBeGreaterThan(0)
    expect(pulse.some((frame) => frame.transform.includes('rotate')), 'motion-pulse 不应旋转').toBe(false)
    expect(new Set(pulse.map((frame) => frame.opacity)).size, 'motion-pulse 应在两个以上明暗值之间走').toBeGreaterThan(1)
  })

  test('按压反馈：值归零，且 scale 不再被过渡', async ({ page }) => {
    const reducedMs = await readDurationTokenMs(page, '--motion-float')
    // 九枚按压按钮逐个覆盖，不抽样。
    const readings = await page.evaluate((selectors: readonly string[]) => selectors.map((selector) => {
      const host = document.createElement('div')
      host.style.cssText = 'position: fixed; left: -9999px; top: 0'
      const button = document.createElement('button')
      // className 不能带前导点，否则读到的是一枚不存在的类。
      button.className = selector.slice(1)
      button.textContent = 'probe'
      host.append(button)
      document.body.append(host)
      const style = getComputedStyle(button)
      const reading = { transitionProperty: style.transitionProperty, transitionDuration: style.transitionDuration }
      host.remove()
      return { selector, ...reading }
    }), pressableSelectors)

    for (const reading of readings) {
      // scale 那条声明还留在各组件的 transition 简写里（它本来就在那儿，删了会连正常动效一起坏）。
      // 本档要保证的是「按下去真的不缩放」，而不是「简写里没有 scale 这三个字母」——
      // 值是 scale: 1，没有可动的东西，过渡也就没有观感。时长统一取本档共享 token。
      const durations = reading.transitionDuration.split(',').map((value) => parseDurationMs(value))
      expect(
        durations.every((value) => Math.abs(value - reducedMs) < 0.5),
        reading.selector + ' 的所有过渡时长都应取本档共享 token，实测 ' + reading.transitionDuration,
      ).toBe(true)
    }

    // 按下时的**值**本身也归零：走真实指针，读回来必须是 1。
    const box = await page.evaluate(() => {
      const button = document.createElement('button')
      button.id = 'reduce-press-probe'
      button.className = 'primary-button'
      button.textContent = '按压探针'
      button.style.cssText = 'position: fixed; left: 24px; top: 160px; z-index: 9999'
      document.body.append(button)
      return null
    })
    void box
    const probeBox = await page.locator('#reduce-press-probe').boundingBox()
    expect(probeBox, '按压探针应已渲染').not.toBeNull()
    await page.mouse.move(probeBox!.x + probeBox!.width / 2, probeBox!.y + probeBox!.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(120)
    const pressedScale = await page.locator('#reduce-press-probe').evaluate((element) => {
      const raw = getComputedStyle(element).scale
      return raw === 'none' ? 1 : Number.parseFloat(raw)
    })
    await page.mouse.up()
    expect(pressedScale, '按下时不应再缩放').toBe(1)
    await page.evaluate(() => document.querySelector('#reduce-press-probe')?.remove())
  })
})


// 真实交互下的同一套断言：静态探针证明的是「词汇退化」，这一组证明「退化真的发生在
// 真实浮层上」，并且浮层仍然开得开、关得掉、DOM 语义不变（功能完全可用）。
// 每个面打开前就开始逐帧采样 transform，一直采到元素被移除——中间任何一帧出现非单位
// 矩阵都算失败，这正是「无位移、无缩放、无过冲」最直接的证伪点。
test.describe('减少动态效果下的真实浮层（票 09）', () => {
  // 采样期间所有「元素在文档里」的帧都必须是非位移矩阵。
  async function sampleOpenClose(
    page: Page,
    selector: string,
    open: () => Promise<void>,
    close: () => Promise<void>,
    // 动的是哪个子元素：锚定浮层动根节点，弹层动里面的面板。用 :scope 拼子选择器，
    // 直接 querySelector('> section') 会抛语法错误（第一版就是这么把自己静音的）。
    childSelector?: string,
  ): Promise<{ frames: string[], opacityFrames: number[] }> {
    await page.evaluate(({ selector, childSelector }) => {
      const state = window as TransformSamplerWindow & { __opacitySamples?: number[] }
      if (state.__transformSampler !== undefined) cancelAnimationFrame(state.__transformSampler)
      state.__transformSamples = []
      state.__opacitySamples = []
      const tick = () => {
        // 根节点与被动画的子节点一起采样：谁带了位移都会被抓到。
        const root = document.querySelector(selector)
        if (root !== null) {
          const inner = childSelector ? root.querySelector(':scope > ' + childSelector) : null
          const rootStyle = getComputedStyle(root)
          state.__transformSamples!.push(rootStyle.transform)
          if (inner !== null && inner !== root) state.__transformSamples!.push(getComputedStyle(inner).transform)
          state.__opacitySamples!.push(Math.min(
            Number.parseFloat(rootStyle.opacity),
            inner ? Number.parseFloat(getComputedStyle(inner).opacity) : 1,
          ))
        }
        state.__transformSampler = requestAnimationFrame(tick)
      }
      tick()
    }, { selector, childSelector: childSelector ?? null })

    await open()
    await expect(page.locator(selector)).toBeVisible()
    await page.waitForTimeout(300)
    await close()
    await expect(page.locator(selector)).toHaveCount(0, { timeout: 3_000 })
    const result = await page.evaluate(() => {
      const state = window as TransformSamplerWindow & { __opacitySamples?: number[] }
      if (state.__transformSampler !== undefined) cancelAnimationFrame(state.__transformSampler)
      state.__transformSampler = undefined
      return { frames: state.__transformSamples ?? [], opacities: state.__opacitySamples ?? [] }
    })
    return { frames: result.frames, opacityFrames: result.opacities }
  }

  test.beforeEach(async ({ page }) => {
    await emulateReducedMotion(page)
    await loginMotionShell(page)
    await expect(page.locator('.modal-backdrop')).toHaveCount(0)
  })

  test('锚定浮层（账户菜单）：开关全程无位移，透明度仍过渡，功能完全可用', async ({ page, isMobile }) => {
    test.skip(isMobile, '账户菜单入口只在桌面布局上')
    const trigger = page.getByTitle('用户账户')
    const result = await sampleOpenClose(
      page,
      '#account-menu',
      () => trigger.click(),
      () => trigger.click(),
    )
    expect(result.frames.length, '应采到多帧').toBeGreaterThan(10)
    const offenders = result.frames.filter((value) => !isIdentityTransform(value))
    expect(offenders, '锚定浮层全程不应出现位移或缩放，实测违规帧：' + JSON.stringify(offenders.slice(0, 5))).toEqual([])
    // 透明度仍然过渡：必须有一帧既不是 0 也不是 1（80ms 的淡入/淡出）。
    expect(
      result.opacityFrames.some((value) => value > 0.02 && value < 0.98),
      '透明度应仍然经过中间值（80ms 过渡还在）',
    ).toBe(true)
    // 功能完全可用：关掉后能重新打开，菜单项仍可点。
    await trigger.click()
    const menu = page.getByRole('menu', { name: '用户账户操作' })
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: '退出登录', exact: true })).toBeVisible()
    await trigger.click()
    await expect(page.locator('#account-menu')).toHaveCount(0)
  })

  test('居中弹层（用户设置）：开关全程无位移，面板仍可交互，DOM 语义不变', async ({ page, isMobile }) => {
    test.skip(isMobile, '用户设置入口在桌面布局上')
    const result = await sampleOpenClose(
      page,
      '.modal-backdrop',
      () => page.getByTitle('用户设置').click(),
      async () => {
        await page.getByRole('dialog', { name: '用户设置' }).getByTitle('关闭').click()
      },
      ':is(section, div)',
    )
    expect(result.frames.length, '应采到多帧').toBeGreaterThan(10)
    const offenders = result.frames.filter((value) => !isIdentityTransform(value))
    expect(offenders, '居中弹层全程不应出现位移或缩放，实测违规帧：' + JSON.stringify(offenders.slice(0, 5))).toEqual([])
    expect(
      result.opacityFrames.some((value) => value > 0.02 && value < 0.98),
      '弹层透明度应仍然经过中间值',
    ).toBe(true)
    // DOM 语义不变：角色与可访问名都还在，弹层能重新打开。
    await page.getByTitle('用户设置').click()
    const dialog = page.getByRole('dialog', { name: '用户设置' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('heading', { name: '用户设置' })).toBeVisible()
    await dialog.getByTitle('关闭').click()
    await expect(page.locator('.modal-backdrop')).toHaveCount(0)
  })

  test('Toast：开关全程无位移，退场不接点击，结束时从 DOM 移除', async ({ page, isMobile }) => {
    test.skip(isMobile, '频道右键菜单只在桌面布局可达')
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
    await page.evaluate(() => {
      const state = window as TransformSamplerWindow
      if (state.__transformSampler !== undefined) cancelAnimationFrame(state.__transformSampler)
      state.__transformSamples = []
      const tick = () => {
        const element = document.querySelector('.action-toast')
        if (element !== null) state.__transformSamples!.push(getComputedStyle(element).transform)
        state.__transformSampler = requestAnimationFrame(tick)
      }
      tick()
    })
    await showCopyToast(page)
    await expect(page.locator('.action-toast')).toHaveCount(1)
    await page.waitForTimeout(150)
    const box = await page.locator('.action-toast').boundingBox()
    if (!box) throw new Error('Toast 没有布局盒')
    await page.locator('.action-toast .action-toast-close').click()
    // 退场期间点它原本所在的位置不应再命中这一条。
    const hitDuringLeave = await page.evaluate(async ({ x, y }: { x: number, y: number }) => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
      const element = document.elementFromPoint(x, y)
      return element !== null && element.closest('.action-toast') !== null
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
    await expect(page.locator('.action-toast')).toHaveCount(0, { timeout: 3_000 })
    const frames = await stopTransformSampler(page)
    expect(frames.length, '应采到 Toast 的帧').toBeGreaterThan(3)
    const offenders = frames.filter((value) => !isIdentityTransform(value))
    expect(offenders, 'Toast 全程不应出现位移或缩放，实测违规帧：' + JSON.stringify(offenders.slice(0, 5))).toEqual([])
    expect(hitDuringLeave, '退场期间不应再接收点击').toBe(false)
  })

  test('成员栏：减少动态效果下直接切换布局，轨道宽度一帧到位', async ({ page, isMobile }) => {
    test.skip(isMobile, '264px 的成员栏列只在桌面布局存在')
    const shell = page.locator('.app-shell')
    const toggle = page.locator('.member-toggle')
    await expect(toggle).toBeVisible()

    // 轨道不过渡：grid 轨道动画是 264px 的大位移面，本档要直接切换。
    const transition = await shell.evaluate((element) => {
      const style = getComputedStyle(element)
      return { property: style.transitionProperty, duration: style.transitionDuration }
    })
    // transition: none → 属性读回 none、时长读回 0s（不是空串）。
    expect(transition.property, '成员栏轨道不应再有过渡').toBe('none')
    expect(transition.duration.split(',').map((value) => value.trim())).toEqual(['0s'])

    // 轨道宽度也不许有中间值：收起后第一次读到的就该是 0。
    // 读 grid 轨道而不是成员栏自身的盒宽——后者含 8px×2 的 padding，收起到 0 之后
    // 仍然量到 16px，会把「轨道已经归零」误判成「还在收」。
    const track = () => shell.evaluate((element) =>
      getComputedStyle(element).gridTemplateColumns.split(' ').map((value) => Number.parseFloat(value)),
    )
    await toggle.click()
    await expect(page.locator('.app-shell.members-collapsed')).toHaveCount(1)
    const collapsedTrack = await track()
    expect(collapsedTrack[collapsedTrack.length - 1], '成员栏轨道收起应一帧到位（无逐帧收窄）').toBe(0)

    await toggle.click()
    await expect(page.locator('.app-shell.members-collapsed')).toHaveCount(0)
    const expandedTrack = await track()
    expect(expandedTrack[expandedTrack.length - 1], '成员栏轨道展开也应一帧到位').toBeCloseTo(264, 0)
    // 成员栏自身的淡入**也**被 responsiveness.css 那条收成 0s（设计文档「直接切换布局」），
    // 所以这里断言的是「没有任何过渡」，而不是「还剩 80ms 的透明度」。
    // 这条用例只关心布局不再滑动；透明度这条留给浮层用例去证明。
    const listTransition = await page.locator('.app-shell > .member-list').evaluate((element) => getComputedStyle(element).transitionDuration)
    expect(
      listTransition.split(',').map((value) => value.trim()).every((value) => value === '0s'),
      '成员栏在当前布局下直接切换，实测 ' + listTransition,
    ).toBe(true)
  })

  test('列表（平台服务器列表）：新增项无位移，归位不做滑动', async ({ page, isMobile }) => {
    test.skip(isMobile, '平台服务器列表在桌面布局可达')
    const reducedMs = await readDurationTokenMs(page, '--motion-float')
    await page.locator('button[title="平台服务器管理"]:visible').first().click()
    const panel = page.getByRole('dialog', { name: '平台服务器' })
    await expect(panel).toBeVisible()
    // 直接读列表项上的过渡：entries 用 TransitionGroup，归位走 -move 词条。
    const reading = await panel.locator('nav[aria-label="平台服务器列表"] > button').first().evaluate((element) => {
      const style = getComputedStyle(element)
      return { transform: style.transform, transitionProperty: style.transitionProperty, transitionDuration: style.transitionDuration }
    })
    expect(isIdentityTransform(reading.transform), '列表项不应带位移').toBe(true)
    // 列表项自身的悬停过渡不受影响，但不能包含 transform。
    expect(reading.transitionProperty, '列表项的过渡不应包含 transform').not.toContain('transform')
    // 归位（-move）词条在本档只过渡透明度。
    const moveReading = await page.evaluate(() => {
      const host = document.createElement('div')
      host.style.cssText = 'position: fixed; left: -9999px; top: 0'
      host.innerHTML = '<button class="motion-list-move">一行</button>'
      document.body.append(host)
      const style = getComputedStyle(host.firstElementChild!)
      const result = { property: style.transitionProperty, duration: style.transitionDuration }
      host.remove()
      return result
    })
    expect(moveReading.property, '列表归位只过渡透明度').toBe('opacity')
    // 时长列表可能比 property 长（浏览器按 CSS 规则循环取值），逐项都必须取本档共享 token。
    expect(
      moveReading.duration.split(',').map((value) => parseDurationMs(value)).every((value) => Math.abs(value - reducedMs) < 0.5),
      '列表归位时长应取本档共享 token，实测 ' + moveReading.duration,
    ).toBe(true)
  })
})


// 吸附器（票 08，src/utils/motion-snap.ts）在减少动态效果下的行为：
// 它按「200ms 内二次切换 → 把正在跑的位移/缩放过渡 finish 掉」工作。本档位移过渡
// 时长已是 0（起点归零、只过渡透明度），所以根本没有 transform 过渡可吸附——
// 吸附器自然空转，不会误伤。这两条把它钉成事实，避免以后有人误以为「不动 = 吸附了」。
test.describe('减少动态效果与吸附器（票 09）', () => {
  test('快速连开连关：没有位移过渡可吸附，只吸附器不误伤透明度', async ({ page, isMobile }) => {
    test.skip(isMobile, '账户菜单入口只在桌面布局上')
    await emulateReducedMotion(page)
    await loginMotionShell(page)
    await expect(page.locator('#account-menu')).toHaveCount(0)
    await page.waitForTimeout(300)

    // 复刻票 08 那条记录器：按元素记「声明时长 / 实际寿命」，区分完整播放与被吸附。
    await page.evaluate(() => {
      const state = window as SnapTraceWindow
      state.__snapTraces = []
      state.__snapOpen = new Map()
      const readDeclared = (element: Element, property: string) => {
        const style = getComputedStyle(element)
        const properties = style.transitionProperty.split(',').map((name) => name.trim())
        const durations = style.transitionDuration.split(',').map((name) => name.trim())
        const index = Math.max(properties.indexOf(property), 0)
        const raw = durations[index % Math.max(durations.length, 1)] ?? '0s'
        const value = Number.parseFloat(raw)
        if (!Number.isFinite(value)) return 0
        return raw.endsWith('ms') ? value : value * 1000
      }
      const onEvent = (type: string) => (event: Event) => {
        const target = event.target
        if (!(target instanceof Element)) return
        const property = (event as TransitionEvent).propertyName
        if (property !== 'transform' && property !== 'opacity') return
        const open = state.__snapOpen!
        const store = open.get(target) ?? {}
        open.set(target, store)
        if (type === 'transitionstart') {
          store[property] = {
            startedAt: performance.now(),
            declaredMs: readDeclared(target, property),
            // 方向用「还接不接点击」判断：退场规则把 pointer-events 设为 none。不读 Vue 的过渡类。
            direction: getComputedStyle(target).pointerEvents === 'none' ? 'leave' : 'enter',
          }
          return
        }
        if (type !== 'transitionend' && type !== 'transitioncancel') return
        const started = store[property]
        if (started === undefined) return
        delete store[property]
        state.__snapTraces!.push({
          property,
          direction: started.direction,
          declaredMs: Math.round(started.declaredMs),
          lifetimeMs: Math.round(performance.now() - started.startedAt),
          outcome: type === 'transitionend' ? 'end' : 'cancel',
        })
      }
      for (const type of ['transitionstart', 'transitionend', 'transitioncancel']) {
        document.addEventListener(type, onEvent(type), true)
      }
    })

    const trigger = page.getByTitle('用户账户')
    // 30ms 的间隔远小于吸附窗口（200ms），票 08 那条用例里正是这种节奏全部吸附。
    for (let index = 0; index < 8; index += 1) {
      await trigger.click()
      await page.waitForTimeout(30)
    }
    await page.waitForTimeout(400)

    const traces = await page.evaluate(() => (window as SnapTraceWindow).__snapTraces ?? [])
    const reducedMs = await readDurationTokenMs(page, '--motion-float')
    // 本档没有任何 transform 过渡：起点归零 + transition-property 只有 opacity。
    expect(
      traces.filter((trace) => trace.property === 'transform'),
      '减少动态效果下不应再产生位移过渡（因此也无所谓吸附）',
    ).toEqual([])
    // 透明度照常过渡：8 次切换至少采到若干条本档时长的过渡，且没有一条被吸附到一帧。
    const opacities = traces.filter((trace) => trace.property === 'opacity')
    expect(opacities.length, '应采到透明度过渡').toBeGreaterThanOrEqual(4)
    for (const trace of opacities) {
      expect(trace.declaredMs, '透明度过渡应声明本档共享 token 的值').toBeCloseTo(reducedMs, 0)
      expect(trace.lifetimeMs, `透明度不该被吸附（实际 ${trace.lifetimeMs}ms / 声明 ${trace.declaredMs}ms）`).toBeGreaterThanOrEqual(20)
    }
    // 终态与最后一次点击一致：8 次是偶数 → 关闭。
    await expect(page.locator('#account-menu')).toHaveCount(0, { timeout: 3_000 })
  })
})

type SnapTrace = {
  property: string
  direction: 'enter' | 'leave'
  declaredMs: number
  lifetimeMs: number
  outcome: 'end' | 'cancel'
}

type SnapTraceWindow = Window & {
  __snapTraces?: SnapTrace[]
  __snapOpen?: Map<Element, Record<string, { startedAt: number, declaredMs: number, direction: 'enter' | 'leave' }>>
}


// ── 共享元素转场（票 10）─────────────────────────────────────────────────
//
// 规格要求「只能做渐进增强」：view-transition-name / startViewTransition() 是
// Baseline 2025，而本项目跑在自建服务器 + 用户任意浏览器上。这一节就是那三条路径的
// 外部证据，断言口径与全文一致——只读计算样式、API 调用记录与最终 DOM，不截图。
//
// 「不支持的浏览器」用 page.addInitScript 把 API 删掉来伪造：这是可控且可重复的证伪装置，
// 比找一台旧浏览器靠谱。伪造必须在 goto 之前注入，否则模块早已读到原生实现。

const SHARED_NAME = 'motion-shared-avatar'

type NamedElementInfo = {
  className: string
  width: number
  isCardRoot: boolean
  insideProfileCard: boolean
}

type NamedFrame = { count: number, elements: NamedElementInfo[] }

// 统计所有带某个 view-transition-name 的元素。用计算样式而不是内联样式：
// 以后若有人改用类名挂标识，这条判据照样成立。
async function countNamedElements(page: Page, name: string): Promise<number> {
  return page.evaluate((name) => {
    let count = 0
    for (const element of document.querySelectorAll('*')) {
      if (getComputedStyle(element).viewTransitionName === name) count += 1
    }
    return count
  }, name)
}

// 从成员列表里开一张资料卡：找到行、先滚到可见（滚动会触发卡片的「视口变化即关闭」，
// 必须与真正的打开分开）、再点。
async function openMemberProfileCard(page: Page, displayName: string): Promise<void> {
  const row = page.locator('.member-row', { hasText: displayName }).first()
  await row.scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  await row.click()
  await expect(page.locator('.profile-card')).toBeVisible()
}

async function closeMemberProfileCard(page: Page): Promise<void> {
  // 卡片没有焦点陷阱，关闭靠「点到自己外面」。
  await page.locator('.channel-title').click()
}

test.describe('共享元素转场：渐进增强（票 10）', () => {
  test.beforeAll(async ({ request }, testInfo) => {
    if (testInfo.project.name.startsWith('android')) return
    // 复用锚定浮层那一节的成员夹具：同一套账号，用例结束统一删。
    if (motionMember.userId !== 0) return
    await request.post('/api/auth/login', { data: { username, password } })
    motionMember.guildId = await firstJoinedGuildID(request)
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`
    motionMember.account.username = `motion_shared_${suffix}`
    motionMember.account.displayName = `共享成员${suffix.slice(-6)}`
    motionMember.userId = (await createGuildMember(request, motionMember.guildId, motionMember.account)).id
  })

  test('支持路径：展开/收回各起一次视图转场，标识同时唯一，结束后摘干净', async ({ page, isMobile }) => {
    test.skip(isMobile, '成员列表入口只在桌面布局上')
    // 记录 startViewTransition 的调用与「调用那一刻页面上带标识的元素数」。
    // 唯一性正是在这一刻最要紧：旧侧已挂上、新侧还没挂。
    await page.addInitScript((name: string) => {
      const state = window as SharedTransitionWindow
      state.__sharedCalls = []
      const describe = (element: Element) => {
        const rect = element.getBoundingClientRect()
        return {
          className: element.getAttribute('class') ?? '',
          width: rect.width,
          isCardRoot: element.classList.contains('profile-card'),
          insideProfileCard: element.closest('.profile-card') !== null,
        }
      }
      const original = Document.prototype.startViewTransition
      if (typeof original !== 'function') return
      Document.prototype.startViewTransition = function (this: Document, ...args: unknown[]) {
        const named: Array<{ className: string, width: number, isCardRoot: boolean, insideProfileCard: boolean }> = []
        for (const element of document.querySelectorAll('*')) {
          if (getComputedStyle(element).viewTransitionName === name) named.push(describe(element))
        }
        state.__sharedCalls!.push({ namedAtCall: named })
        return original.apply(this, args as [() => Promise<void>])
      }
    }, SHARED_NAME)

    await loginMotionShell(page)
    expect(
      await page.evaluate(() => typeof document.startViewTransition),
      '本机 Chromium 应支持视图转场（不支持的话这一节退化成在测另一条路径）',
    ).toBe('function')

    await openMemberProfileCard(page, motionMember.account.displayName)
    // 展开：动画跑完后标识必须已经摘掉，不能常驻在头像或卡片上。
    await expect.poll(() => countNamedElements(page, SHARED_NAME), { message: '展开后不应有元素还挂着共享元素标识' }).toBe(0)
    await expect(page.locator('.profile-card')).toBeVisible()

    await closeMemberProfileCard(page)
    await expect(page.locator('.profile-card')).toHaveCount(0, { timeout: 3_000 })
    await expect.poll(() => countNamedElements(page, SHARED_NAME), { message: '收回后不应有元素还挂着共享元素标识' }).toBe(0)

    const calls = await page.evaluate(() => (window as SharedTransitionWindow).__sharedCalls ?? [])
    expect(calls.length, '展开与收回各应起一次视图转场：' + JSON.stringify(calls)).toBe(2)
    for (const [index, call] of calls.entries()) {
      // 调用那一刻标识已经挂在旧侧身上（打开=头像，收回=卡片），且只有一个。
      expect(call.namedAtCall.length, `第 ${index + 1} 次转场调用时应有且只有一个元素带标识`).toBe(1)
    }
    // 展开的旧侧是触发头像；收回的旧侧是卡片内 56px 头像，不是整张卡片。
    expect(calls[0].namedAtCall[0].className).toContain('avatar')
    expect(calls[0].namedAtCall[0].isCardRoot, '展开的旧侧不应是卡片根').toBe(false)
    expect(calls[0].namedAtCall[0].insideProfileCard, '展开的旧侧应在资料卡外').toBe(false)
    expect(calls[0].namedAtCall[0].width, '触发侧头像应远小于卡片宽度').toBeLessThan(100)
    expect(calls[1].namedAtCall[0].className).toContain('avatar')
    expect(calls[1].namedAtCall[0].isCardRoot, '收回的旧侧不应是卡片根').toBe(false)
    expect(calls[1].namedAtCall[0].insideProfileCard, '收回的旧侧应在资料卡内').toBe(true)
    expect(calls[1].namedAtCall[0].width, '卡片内头像应是 56px').toBeCloseTo(56, 0)
  })

  test('支持路径：视图转场期间标识不会同时出现在两个元素上', async ({ page, isMobile }) => {
    test.skip(isMobile, '成员列表入口只在桌面布局上')
    await loginMotionShell(page)
    // 逐帧采样：整个开合过程里，带标识的元素数永远 ≤ 1。
    // 这条与上一条互补——上一条看的是 API 调用的那一刻，这条看的是中间每一帧。
    await page.evaluate((name: string) => {
      const state = window as SharedTransitionWindow
      state.__namedFrames = []
      const describe = (element: Element) => {
        const rect = element.getBoundingClientRect()
        return {
          className: element.getAttribute('class') ?? '',
          width: rect.width,
          isCardRoot: element.classList.contains('profile-card'),
          insideProfileCard: element.closest('.profile-card') !== null,
        }
      }
      const tick = () => {
        const elements: Array<{ className: string, width: number, isCardRoot: boolean, insideProfileCard: boolean }> = []
        for (const element of document.querySelectorAll('*')) {
          if (getComputedStyle(element).viewTransitionName === name) elements.push(describe(element))
        }
        state.__namedFrames!.push({ count: elements.length, elements })
        state.__namedSampler = requestAnimationFrame(tick)
      }
      tick()
    }, SHARED_NAME)

    await openMemberProfileCard(page, motionMember.account.displayName)
    await page.waitForTimeout(400)
    await closeMemberProfileCard(page)
    await page.waitForTimeout(400)

    const frames = await page.evaluate(() => {
      const state = window as SharedTransitionWindow
      if (state.__namedSampler !== undefined) cancelAnimationFrame(state.__namedSampler)
      return state.__namedFrames ?? []
    })
    expect(frames.length, '应采到多帧').toBeGreaterThan(10)
    const counts = frames.map((frame) => frame.count)
    expect(Math.max(...counts), '同一时刻页面上的共享元素标识不得超过一个').toBeLessThanOrEqual(1)
    expect(Math.max(...counts), '过程里至少要有一帧真的带着标识（否则这条判据是空转）').toBe(1)
    const namedElements = frames.flatMap((frame) => frame.elements)
    expect(namedElements.every((element) => !element.isCardRoot), '整张资料卡根节点不能作为共享元素').toBe(true)
    expect(
      namedElements.some((element) => element.insideProfileCard && element.width > 54 && element.width < 58),
      '至少一帧应把卡片内 56px 的头像命名为共享元素',
    ).toBe(true)
  })

  test('不支持路径：删掉 API 后功能完全可用，不抛错，没有共享元素效果', async ({ page, isMobile }) => {
    test.skip(isMobile, '成员列表入口只在桌面布局上')
    // 证伪装置：在页面脚本跑起来之前把 API 从原型与实例上都删掉。
    await page.addInitScript(() => {
      const proto = Document.prototype as Document & { startViewTransition?: unknown }
      delete proto.startViewTransition
      const instance = document as Document & { startViewTransition?: unknown }
      delete instance.startViewTransition
    })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await loginMotionShell(page)
    expect(await page.evaluate(() => typeof document.startViewTransition), 'API 已被删掉').toBe('undefined')

    const card = page.getByRole('dialog', { name: `${motionMember.account.displayName}的个人信息卡片` })
    await openMemberProfileCard(page, motionMember.account.displayName)
    // 功能完全可用：卡片可见、可交互、标识一个都没有。
    await expect(card).toBeVisible()
    expect(await countNamedElements(page, SHARED_NAME), '不支持时不该挂任何共享元素标识').toBe(0)
    // 卡片里的可交互元素仍可点（功能可用不只是「出现了」）。
    await expect(card.getByRole('button', { name: '语音通话' })).toBeEnabled()

    await closeMemberProfileCard(page)
    await expect(card).toHaveCount(0, { timeout: 3_000 })
    // 再开一次，确认关掉之后仍然能开（状态没有被半吊子的实现卡住）。
    await openMemberProfileCard(page, motionMember.account.displayName)
    await expect(card).toBeVisible()
    await closeMemberProfileCard(page)
    await expect(card).toHaveCount(0, { timeout: 3_000 })
    expect(pageErrors, '不支持路径不应抛出运行时错误').toEqual([])
  })

  test('不支持路径：motion-popover 普通过渡仍在（渐进增强不是替换）', async ({ page, isMobile }) => {
    test.skip(isMobile, '成员列表入口只在桌面布局上')
    await page.addInitScript(() => {
      const proto = Document.prototype as Document & { startViewTransition?: unknown }
      delete proto.startViewTransition
    })
    await loginMotionShell(page)
    // 在卡片出现之前就挂好监听，采一次真正的进场过渡。
    await page.evaluate(() => {
      const state = window as SharedTransitionWindow
      state.__popoverTransitions = []
      document.addEventListener('transitionrun', (event) => {
        const target = event.target
        if (!(target instanceof Element) || !target.classList.contains('profile-card')) return
        const style = getComputedStyle(target)
        state.__popoverTransitions!.push({
          property: (event as TransitionEvent).propertyName,
          opacity: style.opacity,
          pointerEvents: style.pointerEvents,
        })
      }, true)
    })
    await openMemberProfileCard(page, motionMember.account.displayName)
    await page.waitForTimeout(500)
    const traces = await page.evaluate(() => (window as SharedTransitionWindow).__popoverTransitions ?? [])
    expect(traces.length, '不支持路径上资料卡应仍走普通过渡').toBeGreaterThan(0)
    expect(
      traces.map((trace) => trace.property),
      '普通过渡应过渡透明度与位移（弹簧那一条）',
    ).toEqual(expect.arrayContaining(['opacity', 'transform']))
    // 阶段的表达：进场时元素仍接点击，而且透明度还没到终态（正在淡入）——不读过渡类。
    expect(traces.every((trace) => trace.pointerEvents !== 'none'), '进场期间元素应仍接受点击').toBe(true)
    expect(
      traces.some((trace) => Number.parseFloat(trace.opacity) < 1),
      '进场过渡应真的从透明一侧开始',
    ).toBe(true)
    await closeMemberProfileCard(page)
    await expect(page.locator('.profile-card')).toHaveCount(0, { timeout: 3_000 })
  })

  test('减少动效路径：emulateMedia(reduce) 下不调用 startViewTransition', async ({ page, isMobile }) => {
    test.skip(isMobile, '成员列表入口只在桌面布局上')
    // 必须先设偏好再 goto：首屏样式按什么偏好算，决定了组件读到哪一档。
    await emulateReducedMotion(page)
    await page.addInitScript(() => {
      const state = window as SharedTransitionWindow
      state.__sharedCalls = []
      const original = Document.prototype.startViewTransition
      if (typeof original !== 'function') return
      Document.prototype.startViewTransition = function (this: Document, ...args: unknown[]) {
        state.__sharedCalls!.push({ namedAtCall: ['called'] })
        return original.apply(this, args as [() => Promise<void>])
      }
    })
    await loginMotionShell(page)
    expect(
      await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
      'Playwright 应把 reducedMotion: reduce 传给渲染进程',
    ).toBe(true)

    await openMemberProfileCard(page, motionMember.account.displayName)
    await page.waitForTimeout(300)
    await closeMemberProfileCard(page)
    await expect(page.locator('.profile-card')).toHaveCount(0, { timeout: 3_000 })

    const calls = await page.evaluate(() => (window as SharedTransitionWindow).__sharedCalls ?? [])
    expect(calls.length, '减少动态效果下不得调用 startViewTransition').toBe(0)
    expect(await countNamedElements(page, SHARED_NAME), '减少动态效果下不该挂共享元素标识').toBe(0)
  })

  // 回归：卡片开着时点另一个控件（头像、用户设置、频道行），那次点击必须照常生效。
  // 曾经的失败形态：卡片由 document 的 pointerdown(capture) 关掉，而关闭路径在
  // pointerdown 里同步调 startViewTransition —— 浏览器会把紧随其后的 click 整个吞掉，
  // 于是「卡片关了，但那个控件毫无反应」，用户点一下等于点空。干净页面上单独复现过。
  test('卡片开着时点其他控件：卡片关闭且那次点击照常落地（不被视图转场吞掉）', async ({ page, isMobile }) => {
    test.skip(isMobile, '成员列表入口只在桌面布局上')
    await loginMotionShell(page)

    // ① 点头像 → 账户菜单必须打开
    await openMemberProfileCard(page, motionMember.account.displayName)
    await page.getByTitle('用户账户').click()
    await expect(page.locator('#account-menu'), '卡片开着时点头像，账户菜单应照常打开').toBeVisible()
    await expect(page.locator('.profile-card')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.locator('#account-menu')).toHaveCount(0)

    // ② 点用户设置 → 设置弹层必须打开
    await openMemberProfileCard(page, motionMember.account.displayName)
    await page.getByTitle('用户设置').click()
    await expect(page.getByRole('dialog', { name: '用户设置' }), '卡片开着时点用户设置，弹层应照常打开').toBeVisible()
    await page.getByRole('dialog', { name: '用户设置' }).getByTitle('关闭').click()
    await expect(page.getByRole('dialog', { name: '用户设置' })).toHaveCount(0)

    // ③ 点频道行 → 必须真的切过去（以选中状态为准，不以可见性判断）
    await openMemberProfileCard(page, motionMember.account.displayName)
    const selectedBefore = (await page.locator('.channel-row.selected').first().textContent())?.trim() ?? ''
    const targetRow = page.locator('.channel-scroll > .channel-row:not(.selected)').first()
    const targetName = (await targetRow.locator('.channel-label strong').textContent())?.trim() ?? ''
    await targetRow.click()
    await expect(page.locator('.channel-row.selected').first(), '卡片开着时点频道行，选中状态应切过去').toContainText(targetName)
    expect(selectedBefore, '应确实换了频道（否则这条断言等于没测）').not.toContain(targetName)
    await expect(page.locator('.profile-card')).toHaveCount(0)
  })

  test('支持路径：视图转场的时长与曲线走 --motion-* 而不是 UA 默认值', async ({ page, isMobile }) => {
    test.skip(isMobile, '成员列表入口只在桌面布局上')
    await loginMotionShell(page)
    // 伪元素只有在一次转场存在时才可读，所以先起一次、在 ready 之后读。
    const reading = await page.evaluate(async (name: string) => {
      const root = document.documentElement
      const avatar = document.querySelector('.member-row .avatar')
      if (!(avatar instanceof HTMLElement)) return null
      avatar.style.viewTransitionName = name
      const transition = document.startViewTransition(() => {
        avatar.style.viewTransitionName = ''
      })
      await transition.ready
      const group = getComputedStyle(root, `::view-transition-group(${name})`)
      const old = getComputedStyle(root, `::view-transition-old(${name})`)
      const result = {
        groupDuration: group.animationDuration,
        groupTiming: group.animationTimingFunction,
        oldDuration: old.animationDuration,
        tokens: {
          spatial: getComputedStyle(root).getPropertyValue('--motion-spatial').trim(),
          easeOut: getComputedStyle(root).getPropertyValue('--motion-ease-out').trim(),
        },
      }
      transition.skipTransition()
      await transition.finished.catch(() => {})
      return result
    }, SHARED_NAME)
    expect(reading, '成员列表里应能找到头像').not.toBeNull()
    // 时长按「毫秒数」比较、且期望值取 --motion-spatial 的页面真值，不按字符串也不抄数值：
    // 生产构建（vite/rolldown 压缩）会把 220ms 写成 .22s，开发服务器写的是 0.22s；
    // 而调参只改 token 时这条断言不该红。UA 默认是 250ms，读得出来就说明真的是我们的 token。
    const spatialMs = parseDurationMs(reading!.tokens.spatial)
    expect(Number.isFinite(spatialMs) && spatialMs > 0, '--motion-spatial 应可读且为正').toBe(true)
    expect(parseDurationMs(reading!.groupDuration), '共享元素组动画时长应取 --motion-spatial').toBeCloseTo(spatialMs, 0)
    expect(parseDurationMs(reading!.oldDuration), '快照淡变的时长也应取 --motion-spatial').toBeCloseTo(spatialMs, 0)
    // 大位移面只用不过冲曲线：--motion-ease-out 是 cubic-bezier，不是弹簧。
    expect(reading!.tokens.easeOut.startsWith('cubic-bezier'), '大位移面不该套弹簧').toBe(true)
    expect(reading!.groupTiming).not.toContain('linear(')
    expect(await countNamedElements(page, SHARED_NAME), '临时探针的标识应已摘掉').toBe(0)
  })
})

// 卡片切换的逐帧采样：按元素身份给每张卡编号（A=0，B=1），不依赖资料异步加载后的名字。
// 过渡事件本身不适合断言旧卡：Vue 会在 120ms 退场结束的兜底定时器里先摘元素，
// 真实的 transitionend 可能赶不到 document（motion-snap 注释里记录过同一现象）。
type CardSwitchSample = {
  id: number
  name: string
  opacity: number
  scale: number
  translateY: number
}

type CardSwitchFrame = { t: number, cards: CardSwitchSample[] }

type CardSwitchWindow = Window & {
  __switchFrames?: CardSwitchFrame[]
  __switchSampler?: number
}

async function startCardSwitchWatcher(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as CardSwitchWindow
    if (state.__switchSampler !== undefined) cancelAnimationFrame(state.__switchSampler)
    state.__switchFrames = []
    const ids = new WeakMap<Element, number>()
    let nextId = 0
    const startedAt = performance.now()
    const tick = () => {
      const cards = Array.from(document.querySelectorAll('.profile-card')).map((element) => {
        let id = ids.get(element)
        if (id === undefined) {
          id = nextId
          nextId += 1
          ids.set(element, id)
        }
        const style = getComputedStyle(element)
        const matrix = style.transform === 'none' ? new DOMMatrix() : new DOMMatrix(style.transform)
        return {
          id,
          name: (element.textContent ?? '').trim().slice(0, 12),
          opacity: Number.parseFloat(style.opacity),
          scale: matrix.m11,
          translateY: matrix.m42,
        }
      })
      state.__switchFrames!.push({ t: performance.now() - startedAt, cards })
      state.__switchSampler = requestAnimationFrame(tick)
    }
    tick()
  })
}

async function stopCardSwitchWatcher(page: Page): Promise<CardSwitchFrame[]> {
  return page.evaluate(() => {
    const state = window as CardSwitchWindow
    if (state.__switchSampler !== undefined) cancelAnimationFrame(state.__switchSampler)
    state.__switchSampler = undefined
    return state.__switchFrames ?? []
  })
}

// ── 资料卡切换动效（票 14）───────────────────────────────────────────────
//
// 回归：卡片 A 开着时点另一个头像 B。pointerdown 先把 A 送进退场，click 才打开 B，
// 两张卡会短暂共存。三条失败形态都在这条路径上：
//   ① 旧卡还在 DOM 里时起视图转场 —— A 被冻进旧快照、B 这半程 :css="false"；
//   ② 吸附时钟只按 motion-popover 记 —— A 的退场把 B 的进门弹簧一帧推到终点；
//   ③ profileCardElement 取第一张卡 —— 共享元素挂到正在退场的 A 身上。
// 这里断言外部行为：两张卡各自的位移过渡都完整跑完，且这次切换不起视图转场。
test.describe('资料卡切换动效（票 14）', () => {
  test('卡片开着时点另一个头像：旧卡收回、新卡弹出，且不起共享元素转场', async ({ page, request }, testInfo) => {
    test.skip(testInfo.project.name.startsWith('android'), '成员列表入口只在桌面布局上')

    await request.post('/api/auth/login', { data: { username, password } })
    const guildId = await firstJoinedGuildID(request)
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`
    const cardA = {
      username: `switch_a_${suffix}`,
      displayName: `切换甲${suffix.slice(-6)}`,
      password: 'card-switch-password-a',
    }
    const cardB = {
      username: `switch_b_${suffix}`,
      displayName: `切换乙${suffix.slice(-6)}`,
      password: 'card-switch-password-b',
    }
    let userIdA = 0
    let userIdB = 0
    try {
      userIdA = (await createGuildMember(request, guildId, cardA)).id
      userIdB = (await createGuildMember(request, guildId, cardB)).id

      // 每个用例自己造两张相邻排序的卡，不依赖共享夹具；在 goto 之前注入计数器，
      // 才能把 openProfileCard 里的 startViewTransition 调用全部记下来。
      await page.addInitScript(() => {
        const state = window as SharedTransitionWindow
        state.__sharedCalls = []
        const original = Document.prototype.startViewTransition
        if (typeof original !== 'function') return
        Document.prototype.startViewTransition = function (this: Document, ...args: unknown[]) {
          state.__sharedCalls!.push({ namedAtCall: [] })
          return original.apply(this, args as [() => Promise<void>])
        }
      })
      await loginMotionShell(page)
      await startTransitionRecorder(page, '.profile-card')

      const rowA = page.locator('.member-row', { hasText: cardA.displayName }).first()
      const rowB = page.locator('.member-row', { hasText: cardB.displayName }).first()
      // 先把 B 行滚进视口；A/B 显示名同前缀，排序相邻，两行应同时在视口里。
      // 卡片打开后不能再滚：卡片的 scroll(capture) 监听会把它自己关掉。
      await rowB.scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
      await expect(rowA, '两张卡的行应同时可见，否则切换要先滚动、测到的就不是原地切换').toBeInViewport()
      await expect(rowB, '两张卡的行应同时可见').toBeInViewport()

      await rowA.click()
      await expect(page.locator('.profile-card')).toBeVisible()
      // 等 A 的进场弹簧结束，并且离开 200ms 吸附窗口：这样 A 的退场必须完整播放，
      // 不会因为「刚开就切」被吸附掉，正好把本票与票 08 的边界分开。
      await page.waitForTimeout(900)
      await expect(rowB, '打开 A 之后 B 行仍应留在原处').toBeInViewport()

      await resetTransitionRecorder(page)
      await page.evaluate(() => { (window as SharedTransitionWindow).__sharedCalls = [] })
      await startCardSwitchWatcher(page)

      await rowB.click()
      await page.waitForTimeout(800)

      const frames = await stopCardSwitchWatcher(page)
      const traces = await collectTraces(page)
      const entering = traces.find((trace) => trace.property === 'transform' && trace.direction === 'enter')
      expect(entering, '新卡应有位移进场（完整弹出）: ' + JSON.stringify(traces)).toBeDefined()

      const springMs = await readDurationTokenMs(page, '--motion-dur-spring-snappy')
      expect(entering!.declaredMs, '新卡进场仍声明 snappy 弹簧时长').toBeCloseTo(springMs, 0)
      // 吸附的指纹是「声明完整时长、实际一两帧就结束」。
      expect(
        entering!.lifetimeMs,
        `新卡弹簧应完整播放，不被旧卡退场吸附（实际 ${entering!.lifetimeMs}ms / 声明 ${entering!.declaredMs}ms）`,
      ).toBeGreaterThan(entering!.declaredMs * 0.6)

      // A 是切换前就在文档里的那张卡（编号 0），B 是后挂的那张（编号 1）。
      const oldSamples = frames.flatMap((frame) => frame.cards.filter((card) => card.id === 0))
      const newSamples = frames.flatMap((frame) => frame.cards.filter((card) => card.id === 1))
      expect(
        frames.filter((frame) => frame.cards.length === 2).length,
        '切换瞬间应能采到两张卡共存（旧卡正在退场）',
      ).toBeGreaterThan(1)
      expect(oldSamples.length, '应采到旧卡的退场帧').toBeGreaterThan(1)
      expect(newSamples.length, '应采到新卡的进场帧').toBeGreaterThan(1)
      expect(
        oldSamples.some((card) => card.opacity > 0.02 && card.opacity < 0.98 && (card.scale < 0.999 || card.translateY > 0.2)),
        '旧卡收回应出现透明度与位移的中间值，而不是被冻在旧快照里',
      ).toBe(true)
      expect(
        newSamples.some((card) => card.opacity > 0.02 && card.opacity < 0.98),
        '新卡弹出应出现透明度中间值',
      ).toBe(true)
      expect(Math.min(...newSamples.map((card) => card.scale)), '新卡弹簧应从 96% 缩放开始').toBeLessThan(0.995)
      expect(Math.max(...newSamples.map((card) => card.scale)), '新卡弹簧应出现过冲，证明不是淡入到终态').toBeGreaterThan(1.0005)

      const calls = await page.evaluate(() => (window as SharedTransitionWindow).__sharedCalls ?? [])
      expect(calls, '卡片切换不应再起视图转场（否则旧卡会被冻进旧快照）').toHaveLength(0)

      await expect(page.getByRole('dialog', { name: `${cardB.displayName}的个人信息卡片` })).toBeVisible()
      await expect(page.locator('.profile-card'), '旧的 A 退场后只剩 B 一张卡').toHaveCount(1)
    } finally {
      if (userIdB !== 0) await deletePlatformUser(request, userIdB, cardB.username)
      if (userIdA !== 0) await deletePlatformUser(request, userIdA, cardA.username)
    }
  })

  test('快速 A/B 往返：B 的进场弹簧不被自己的旧时钟吸附', async ({ page, request }, testInfo) => {
    test.skip(testInfo.project.name.startsWith('android'), '成员列表入口只在桌面布局上')

    await request.post('/api/auth/login', { data: { username, password } })
    const guildId = await firstJoinedGuildID(request)
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`
    const cardA = {
      username: `switch_hot_a_${suffix}`,
      displayName: `热切甲${suffix.slice(-6)}`,
      password: 'card-switch-password-a',
    }
    const cardB = {
      username: `switch_hot_b_${suffix}`,
      displayName: `热切乙${suffix.slice(-6)}`,
      password: 'card-switch-password-b',
    }
    let userIdA = 0
    let userIdB = 0
    try {
      userIdA = (await createGuildMember(request, guildId, cardA)).id
      userIdB = (await createGuildMember(request, guildId, cardB)).id
      await loginMotionShell(page)
      await startTransitionRecorder(page, '.profile-card')

      const rowA = page.locator('.member-row', { hasText: cardA.displayName }).first()
      const rowB = page.locator('.member-row', { hasText: cardB.displayName }).first()
      await rowB.scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
      await expect(rowA, '两张卡的行应同时可见').toBeInViewport()
      await expect(rowB, '两张卡的行应同时可见').toBeInViewport()

      // A 先打开（共享元素路径，不产生 B 的 CSS 时钟）。
      await rowA.click()
      await page.waitForTimeout(300)

      // B 切入：B 的 CSS 进场开始，时钟被点亮。
      await rowB.click()
      await page.waitForTimeout(250)

      // A 再切回：B 的进场被打断，B 的时钟停在这次取消时刻。
      await rowA.click()
      await page.waitForTimeout(50)

      // 立刻切回 B：距 B 的上一次动效远小于 200ms。没有免吸附标记时，
      // B 的 transform 会在 transitionrun 里被 Animation.finish() 一帧推到终点，只剩淡入。
      await resetTransitionRecorder(page)
      await rowB.click()
      await page.waitForTimeout(800)

      const traces = await collectTraces(page)
      const entering = traces.find((trace) => trace.property === 'transform' && trace.direction === 'enter')
      expect(entering, '切回 B 应采到 B 的位移进场: ' + JSON.stringify(traces)).toBeDefined()
      expect(
        entering!.lifetimeMs,
        `切回 B 的弹簧应完整播放，不被 B 自己的旧时钟吸附（实际 ${entering!.lifetimeMs}ms / 声明 ${entering!.declaredMs}ms）`,
      ).toBeGreaterThan(60)
      // 标记只该出现在卡片切换的这次进场；它让上一条断言成立。
      await expect(page.locator('.profile-card')).toHaveAttribute('data-motion-skip-snap', '')
      await expect(page.getByRole('dialog', { name: `${cardB.displayName}的个人信息卡片` })).toBeVisible()
    } finally {
      if (userIdB !== 0) await deletePlatformUser(request, userIdB, cardB.username)
      if (userIdA !== 0) await deletePlatformUser(request, userIdA, cardA.username)
    }
  })

  // 同一用户、换一个触发点重新打开（票 16）：成员栏点自己的行打开卡片，再点聊天记录里
  // 自己的头像。pointerdown 先把旧卡送进 120ms 退场，4ms 后的 click 打开同一张卡：
  //   · profileCard.value 已在 update() 里同步清成 null，但旧卡的 DOM 还在 → cardMounted；
  //   · lastClosedProfileCard 记的是同一个人 → 旧实现在这里不给 data-motion-skip-snap；
  //   · 吸附时钟按 profile-card:<userId> 分账，同一人共用一条 → 新卡的 transform
  //     transitionrun 被判成「200ms 内二次切换」，Animation.finish() 把它一帧推到终点。
  // 实测（修复前）：opacity 跑满 150ms，transform 声明 405ms 却只有 16ms —— 只剩淡入。
  test('同一用户换触发点重开：新卡的弹出弹簧完整播放，不被自己的旧进场时钟吸附', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name.startsWith('android'), '成员列表入口只在桌面布局上')
    await page.addInitScript(() => {
      const state = window as SharedTransitionWindow
      state.__sharedCalls = []
      const original = Document.prototype.startViewTransition
      if (typeof original !== 'function') return
      Document.prototype.startViewTransition = function (this: Document, ...args: unknown[]) {
        state.__sharedCalls!.push({ namedAtCall: [] })
        return original.apply(this, args as [() => Promise<void>])
      }
    })
    await loginMotionShell(page)

    // 两条自己发的消息：它们的作者头像就是「同一个人的另一枚触发器」。
    // 这里不依赖实时推送（dev 代理下的 WS 会反复重连），发完重新加载，消息从 HTTP 拉回来。
    const marker = `换触发点${Date.now().toString(36)}`
    const composer = page.getByPlaceholder(/^发送消息到 #/)
    for (const suffix of ['甲', '乙']) {
      await composer.fill(`${marker}${suffix}`)
      await page.getByTitle('发送消息').click()
      // 发送完成后输入框会清空；等它清空说明 POST 已经回来，再去重载。
      await expect(composer).toHaveValue('', { timeout: 5_000 })
    }
    await page.reload()
    await expect(page.getByRole('heading', { name: '文字聊天', exact: true })).toBeVisible()
    const changelogAfterReload = page.getByRole('dialog', { name: '更新日志' })
    if (await changelogAfterReload.isVisible()) await changelogAfterReload.getByTitle('关闭').click()
    // 记录器要装在重载之后：换文档会把监听器一起带走。
    await startTransitionRecorder(page, '.profile-card')
    await expect(page.locator('.message-row').filter({ hasText: `${marker}乙` })).toHaveCount(1)
    await expect(page.locator('.message-row').filter({ hasText: `${marker}甲` })).toHaveCount(1)
    const ownName = ((await page.locator('.message-row').last().locator('.message-author-name').textContent()) ?? '').trim()
    expect(ownName, '应能读到自己的显示名，用来在成员栏里找到自己那一行').not.toBe('')

    // ① 第一个触发点：成员栏里自己那一行。
    const memberRow = page.locator('.member-row', { hasText: ownName }).first()
    await memberRow.scrollIntoViewIfNeeded()
    // 滚动本身会触发卡片的「视口变化即关闭」，必须与真正的打开分开。
    await page.waitForTimeout(300)
    await memberRow.click()
    await expect(page.locator('.profile-card')).toBeVisible()
    // 等 405ms 弹簧跑完并离开 200ms 吸附窗口：下面的失败只可能来自第二次进场本身。
    await page.waitForTimeout(900)

    await resetTransitionRecorder(page)
    await page.evaluate(() => { (window as SharedTransitionWindow).__sharedCalls = [] })
    await startCardSwitchWatcher(page)

    // ② 第二个触发点：聊天记录里自己的头像。
    const messageAvatar = page.locator('.message-author-avatar').last()
    await expect(messageAvatar).toBeInViewport()
    await messageAvatar.click()
    await page.waitForTimeout(800)

    const frames = await stopCardSwitchWatcher(page)
    const traces = await collectTraces(page)
    const entering = traces.find((trace) => trace.property === 'transform' && trace.direction === 'enter')
    expect(entering, '换触发点重开应采到新卡的位移进场: ' + JSON.stringify(traces)).toBeDefined()
    const springMs = await readDurationTokenMs(page, '--motion-dur-spring-snappy')
    expect(entering!.declaredMs, '新卡进场仍声明 snappy 弹簧时长').toBeCloseTo(springMs, 0)
    // 吸附的指纹是「声明完整时长、一两帧就结束」。这条与下面那条口径互补：
    // 一条看过渡寿命，一条看逐帧的缩放过冲。
    expect(
      entering!.lifetimeMs,
      `换触发点重开时弹簧应完整播放，不被上一张卡的进场时钟吸附（实际 ${entering!.lifetimeMs}ms / 声明 ${entering!.declaredMs}ms）`,
    ).toBeGreaterThan(entering!.declaredMs * 0.6)

    // 旧卡是切换前就在文档里的那张（编号 0），新卡后挂（编号 1）。
    const newSamples = frames.flatMap((frame) => frame.cards.filter((card) => card.id === 1))
    expect(newSamples.length, '应采到新卡的进场帧').toBeGreaterThan(1)
    expect(Math.min(...newSamples.map((card) => card.scale)), '新卡弹簧应从 96% 缩放开始').toBeLessThan(0.995)
    expect(Math.max(...newSamples.map((card) => card.scale)), '新卡弹簧应出现过冲，证明不是淡入到终态').toBeGreaterThan(1.0005)

    // 换的只是触发点，不是「同一个元素在移动」：这条仍走普通锚点浮层。
    // 旧卡此刻还在一帧帧收回，任何快照转场都会把它冻进旧图。
    const calls = await page.evaluate(() => (window as SharedTransitionWindow).__sharedCalls ?? [])
    expect(calls, '换触发点重开仍不该起视图转场（旧卡还在退场）').toHaveLength(0)
    await expect(page.locator('.profile-card'), '旧卡退场后只剩一张').toHaveCount(1)
  })
})

type SharedTransitionWindow = Window & {
  __sharedCalls?: Array<{ namedAtCall: NamedElementInfo[] }>
  __namedFrames?: NamedFrame[]
  __namedSampler?: number
  __popoverTransitions?: Array<{ property: string, opacity: string, pointerEvents: string }>
}
