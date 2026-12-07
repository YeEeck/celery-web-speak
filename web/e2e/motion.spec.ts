import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { createGuildMember, deletePlatformUser, firstJoinedGuildID, type TestAccount } from './api-helpers'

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
          frames.push({
            inDocument: true,
            fade: Math.min(readOpacity(target), child ? readOpacity(child) : 1),
            pointerEvents: getComputedStyle(target).pointerEvents,
          })
        } else {
          frames.push({ inDocument: false, fade: Number.NaN, pointerEvents: '' })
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
    async open(page) {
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
