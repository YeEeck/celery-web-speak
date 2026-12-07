import { expect, test, type BrowserContext, type Locator, type Page, type WebSocketRoute } from '@playwright/test'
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
  // 正在退场：Vue 在整个过渡期间挂着 leave-active 类。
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
          leaving: element.classList.contains('motion-toast-leave-active'),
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

// 进场跑完 = 每条的计算透明度都停在 1；位置也是这时才稳定下来（进场期间带 translateY(-8px)）。
async function expectToastsSettled(page: Page, count: number): Promise<void> {
  await expect(page.locator('.action-toast')).toHaveCount(count)
  await expect.poll(() => page.evaluate(() => Array.from(document.querySelectorAll('.action-toast'))
    .map((element) => Number.parseFloat(getComputedStyle(element).opacity).toFixed(3))
    .join(','))).toBe(Array.from({ length: count }, () => '1.000').join(','))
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
          leaving: element.classList.contains('motion-toast-leave-active'),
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
    const before = await readToastBoxes(page)
    expect(before.map((item) => item.tag)).toEqual(['first', 'second', 'third'])

    await startToastSampler(page)
    // 连点两条：先关中间那条（它下面还有一条，脱流后最容易跳位），再关剩下那条。
    await page.locator('[data-toast-probe="second"] .action-toast-close').click()
    await page.waitForTimeout(400)
    await page.locator('[data-toast-probe="first"] .action-toast-close').click()
    await page.waitForTimeout(400)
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

    // 脱流项原地淡出：整段退场里它只该走 leave-to 那 8px 位移，不该跑到别处去。
    // 这一条是 before-leave 钉位的证伪装置——不钉的话 static position 会落到栈顶，
    // 中间那条会在淡出的同时一路滑到栈顶（实测走 46px），看起来像被吸上去。
    for (const tag of ['first', 'second']) {
      const trace = toastTrace(frames, tag)
      const index = trace.findIndex((item) => item.leaving)
      expect(index, tag + ' 应进入退场').toBeGreaterThan(0)
      const leavingTops = trace.slice(index).map((item) => item.top)
      const travel = Math.max(...leavingTops) - Math.min(...leavingTops)
      expect(travel, tag + ' 退场期间应原地淡出，不该滑到别处').toBeLessThanOrEqual(12)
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

    for (const [name, reading] of Object.entries(readings)) {
      expect(reading.position, name + ' 的退场项应脱流').toBe('absolute')
      expect(reading.pointerEvents, name + ' 的退场项应停止接收点击').toBe('none')
      expect(Number.parseFloat(reading.opacity), name + ' 的退场终点应是透明').toBe(0)
      expect(reading.transform, name + ' 的退场终点应带位移/缩放').not.toBe('none')
      expect(reading.transitionProperty, name + ' 的退场应过渡 opacity 与 transform').toContain('opacity')
      expect(reading.transitionProperty, name + ' 的退场应过渡 opacity 与 transform').toContain('transform')
      // 退场用 exit 时长（--motion-exit-float = 120ms），不是进场的 160ms。
      expect(reading.transitionDuration, name + ' 的退场时长应是 exit 档').toContain('0.12s')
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
