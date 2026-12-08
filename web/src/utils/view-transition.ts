// 共享元素转场（票 10）：头像 → 个人资料卡，只做这一处试点，只做渐进增强。
//
// 一、为什么不引 polyfill
// View Transitions 是 Baseline 2025（2025-10 才转「新可用」），而本项目要跑在自建服务器 +
// 用户任意浏览器上。`document.startViewTransition` 是浏览器原生 API，特性检测一行就够；
// polyfill 要把整棵 DOM 快照化，代价远大于这一处试点。不支持时静默退化——组件上已有的
// `motion-popover` 普通过渡照常播，功能完全可用。
//
// 二、为什么只做一处
// 只有「同一个东西在移动」才配得上共享元素。页签、频道切换不是同一元素在移动，
// 用快照转场会误导读者的空间认知（spec 明确排除）。
//
// 三、为什么共享元素标识必须同时唯一
// 实测（Chromium 149）：同一时刻两个元素带同一个 `view-transition-name` 时，浏览器报
// `Unexpected duplicate view-transition-name`，`ready` 变成 rejected，整次过渡作废——
// 一个伪元素动画都不跑。头像在成员列表、消息行、语音参与者里会出现多次，所以标识不能
// 一直挂在自己身上。两条保证：
//   ① 只在「这一帧要拿它当共享元素」时挂上，截完图立刻摘掉（见 runSharedTransition）；
//   ② 本模块只记一个持有者，命名新的之前先摘旧的——同一时刻最多一个，由构造保证，
//      不依赖调用方的入场顺序。
//
// 四、两侧各是谁
// 展开：旧侧 = 触发点里的头像，新侧 = 资料卡内自己的 56px 头像。收回：反过来。
// 卡片根节点**不参与**：挂 .profile-card 会让浏览器把头像快照形变到整张卡片外框。
// 两侧都必须是**活着的、可见的**元素：离场中的副本不是有效的新侧。
//
// 五、为什么调用方要在支持的路径上关掉 Vue 的进场/退场
// 实测：视图转场跑起来时页面自己的 DOM 不被绘制，画面上只有两张快照。所以新快照拍到
// 什么，用户就看到什么——而 Vue 的进场第一帧是 opacity 0 / scale(.96)，拍下来就是
// 「头像长成一个看不见的盒子」。支持路径因此把 `<Transition :css="false">` 关掉，
// 动效交给视图转场；不支持与减少动态效果的路径原样保留 `motion-popover`。

/** 共享元素标识。同时唯一由 `nameSharedElement` 保证，CSS 侧按同名选择器调曲线。 */
export const SHARED_ELEMENT_NAME = 'motion-shared-avatar'

/** 触发点里的头像。成员行、消息行、语音参与者行都套着 UserAvatar 的根节点。 */
const AVATAR_SELECTOR = '.avatar'

/** 资料卡根节点。单例浮层，页面上同时最多一个。 */
const PROFILE_CARD_SELECTOR = '.profile-card'

type MatchMediaLike = (query: string) => { matches: boolean } | null | undefined

export type StartViewTransition = (callback: () => Promise<void>) => ViewTransition

/** 特性检测：只看 `startViewTransition` 是不是函数。属性存在但不可调用不算支持。 */
export function supportsViewTransitions(doc: Document | null | undefined): boolean {
  return typeof doc?.startViewTransition === 'function'
}

/**
 * 减少动态效果：直接跳过共享元素转场，不调 `startViewTransition`。
 * 视图转场的伪元素挂在文档根上，形变由浏览器完成，组件级那套「起点归零、只过渡透明度」
 * 够不着它——本档只能整条不启用。
 */
export function prefersReducedMotion(matchMediaFn: MatchMediaLike | null | undefined): boolean {
  if (typeof matchMediaFn !== 'function') return false
  try {
    return matchMediaFn('(prefers-reduced-motion: reduce)')?.matches === true
  } catch {
    return false
  }
}

/**
 * 三条判据合成一处：支持、且没开减少动态效果。
 * 返回启动函数（拿不到就是 null）。**每次操作时现取**，不在模块加载时缓存——
 * e2e 的「不支持路径」正是靠初始化时删掉 API 来伪造的，缓存会让它测不到。
 */
export function sharedTransitionStart(
  doc: Document | null | undefined,
  matchMediaFn: MatchMediaLike | null | undefined,
): StartViewTransition | null {
  if (!supportsViewTransitions(doc) || prefersReducedMotion(matchMediaFn)) return null
  return doc!.startViewTransition.bind(doc)
}

/** 从一个触发元素里找头像；找不到就退回触发元素自己。 */
export function sharedAvatarOf(trigger: Element | null | undefined): HTMLElement | null {
  if (!trigger) return null
  const avatar = trigger.querySelector(AVATAR_SELECTOR)
  if (avatar instanceof HTMLElement) return avatar
  return trigger instanceof HTMLElement ? trigger : null
}

/**
 * 资料卡根节点。稳定状态同时最多一张；卡片切换的退场窗口里旧卡还在文档里，
 * 新卡总是后挂的那一张，所以取最后一个。取第一个会拿到正在退场的旧卡，
 * 共享元素与收尾就会挂到旧卡身上。
 */
export function profileCardElement(root: ParentNode | null | undefined): HTMLElement | null {
  const elements = root?.querySelectorAll?.(PROFILE_CARD_SELECTOR)
  const element = elements !== undefined && elements.length > 0 ? elements[elements.length - 1] : null
  return element instanceof HTMLElement ? element : null
}

// 当前持有标识的元素。命名新的之前先摘旧的，所以同一时刻最多一个。
let namedElement: HTMLElement | null = null

/** 摘掉当前共享元素标识（幂等）。 */
export function releaseSharedElement(): void {
  if (namedElement === null) return
  namedElement.style.viewTransitionName = ''
  namedElement = null
}

/**
 * 把一个元素挂上共享元素标识，返回只摘它自己的函数（幂等）。
 * 先摘旧的再挂新的——「同时唯一」就落在这两行上。
 */
export function nameSharedElement(element: HTMLElement | null | undefined): () => void {
  releaseSharedElement()
  if (!element) return () => {}
  element.style.viewTransitionName = SHARED_ELEMENT_NAME
  namedElement = element
  return () => {
    // 只摘自己：晚到的 settle 不许把后来者身上的标识一起清掉。
    if (namedElement !== element) return
    releaseSharedElement()
  }
}

/** 当前挂着的元素（e2e 与调试用；产品路径不读它）。 */
export function currentSharedElement(): HTMLElement | null {
  return namedElement
}

export type SharedTransitionSteps = {
  /** 截旧图之前：把标识挂到旧侧。返回只摘自己的函数。 */
  markOld?: () => (() => void) | void
  /** DOM 更新，浏览器等它落定再截新图。 */
  update: () => Promise<void>
  /** 更新之后、截新图之前：把标识挂到新侧。返回只摘自己的函数。 */
  markNew?: () => (() => void) | void
  /** 两张图都截完之后（成功、被跳过、被打断都走这里）。 */
  settle?: () => void
}

/**
 * 跑一次带共享元素的过渡，返回是否真的起了视图转场。
 *
 * 拿不到启动函数（不支持 / 减少动态效果）时**一步都不碰共享元素标识**，只把更新做完并
 * 返回 false——调用方在那条路上保留 `motion-popover` 普通过渡，功能完全可用。
 *
 * 顺序（每一步都是为「唯一」与「拍得到」服务的）：
 *   ① markOld            —— 截旧图之前，旧侧已就位
 *   ② startViewTransition —— 截旧图
 *   ③ 回调：摘旧侧 → update() → markNew —— 截图之间不留同名重叠，新侧在截新图前就位
 *   ④ ready：settle      —— 两张图都截完，标识不再有读者
 * 任何一条路径（含异常与被跳过）都不会把标识留在页面上。
 */
export function runSharedTransition(
  steps: SharedTransitionSteps,
  options: { start?: StartViewTransition | null } = {},
): boolean {
  const start = options.start ?? null
  if (typeof start !== 'function') {
    // 不支持：直接更新，不做任何与视图转场有关的事。**同步调用**（更新函数在第一个
    // await 之前就把状态改完），这样这条路径的行为与没有本特性时逐字一致。
    void Promise.resolve(steps.update()).catch(() => {})
    return false
  }

  let releaseOld: (() => void) | void
  let releaseNew: (() => void) | void
  const settle = () => {
    if (typeof releaseOld === 'function') releaseOld()
    if (typeof releaseNew === 'function') releaseNew()
    releaseOld = undefined
    releaseNew = undefined
    steps.settle?.()
  }

  // 更新回调里第一件事：先摘旧侧。两张快照之间不留同名重叠。
  const unmarkOld = () => {
    if (typeof releaseOld === 'function') releaseOld()
    releaseOld = undefined
  }

  let settled = false
  let updated = false
  const settleOnce = () => {
    if (settled) return
    settled = true
    settle()
  }

  releaseOld = steps.markOld?.()
  let transition: ViewTransition
  try {
    transition = start(async () => {
      unmarkOld()
      try {
        await steps.update()
      } finally {
        releaseNew = steps.markNew?.()
        updated = true
      }
    })
  } catch {
    // 文档不在活动状态之类：退回普通过渡，功能不受影响。
    settleOnce()
    void Promise.resolve().then(steps.update).catch(() => {})
    return false
  }

  // 过渡被跳过、被打断都是正常路径，不是错误：吞掉 rejection，别变成未处理的拒绝。
  // settle 挂在 ready 上（规范保证它在两张快照都截完之后兑现）。
  // finished 只是兜底：规范之外若出现「ready 永不结算」，至少还能在动画结束时收尾——
  // 但它必须等更新回调跑完才允许生效，否则会把还没挂上的新侧漏在外面。settle 幂等。
  void transition.ready.then(settleOnce, settleOnce)
  void transition.finished.then(
    () => { if (updated) settleOnce() },
    () => { if (updated) settleOnce() },
  ).catch(() => {})
  return true
}
