// 吸附（票 08）：200ms 内二次切换时，省略位移与缩放，直接给终态。
//
// 一、时钟从哪来
// 只来自过渡事件：transitionrun / transitionstart / transitionend / transitioncancel。
// 它们是元素自己派发的，浏览器已经把时长算完。不用 requestAnimationFrame 轮询，
// 也不拿点击间隔当时钟——点击与动效起点不同步（Vue 的 enter 要等两帧才起跑，
// 期间用户可能又点了一次），拿点击计时会在「慢速点击但动效刚开始」时误吸附。
//
// 记的是「这次位移过渡什么时候结束」，而不是「什么时候开始」：规格写的就是过渡结束的时间戳。
// 结束时刻有两条来源，「开始时刻 + 声明时长」是主路，transitionend 到达时用事件自带的
// 精确时间覆盖。为什么主路不能只等 transitionend：离场时 Vue 会在兜底定时器里把元素摘掉，
// 真实的 end 排在同一个任务之后，元素已经脱离文档，事件再也到不了 document
// （实测：离场那一条永远等不到结局，时钟停在上一次进场，「关掉后立刻重开」被判成
// 700ms 前的旧动效，吸附整条路径失效）。
//
// 二、时钟按「面」记，不按元素记
// Vue 的 <Transition> 每次开关都新建 DOM 节点：同一个菜单快速连开连关，十次点击是十个
// 不同元素（实测：每次开都是新节点，旧的只活到退场结束）。按元素记时钟，新元素永远
// 读不到上一次的时间戳，吸附就永远不会触发。所以键取「动效面」：元素自身或祖先身上
// 的 motion-* 过渡类（motion-popover-enter-active / motion-toast-move / ...），
// 去掉 enter/leave/move 后缀后归并成一个键。这正是票 01–07 一直在用的那套词汇。
// 同一个面里会换内容的实例（资料卡按用户）再挂 data-motion-key 分账：旧卡的退场
// 不能被当成同一控件的连点，去把另一张新卡的进场吸附掉。卡片切换的那次进场还挂
// data-motion-skip-snap：不同卡片之间不是「连点同一控件」，本次进场不该被旧时钟吸附。
// 面的归属在 transitionrun 那一刻就记下来（见下）：Vue 会在过渡结束时先摘掉类再让
// transitionend 冒出来，届时按类名反查只会拿到 null。
//
// 三、为什么时钟不挂到全局
// 触发器自己也有过渡：按压反馈的 scale 是 405ms。如果用「全应用最近一次过渡」当钟，
// 按下账户按钮的瞬间钟就热了，之后每次打开菜单都会被吸附，慢速路径永远播不出来。
// 只认带 motion-* 过渡类的面，按压与悬停自然被排除在外。
//
// 四、为什么「打断」不用计数，只看时间戳
// 被打断的那条过渡会派发 transitioncancel，正好发生在二次切换的那一刻；而「还在跑」
// 本身就是「结束时刻在未来」。两种情况在时间戳上是同一件事：窗口内的那一次判据就覆盖了。
// 试过维护「这个面还有几条在跑」的计数，它在元素被 Vue 摘掉时（离场结束、元素脱离文档，
// 剩余事件不再冒泡到 document）会漏减，之后每次切换都被误判成「被打断」而吸附，
// 慢速路径再也播不完整。
//
// 五、怎么「设为 0」
// 不把 transition-duration 改成 0：那会连透明度一起归零，而透明度必须继续过渡。
// 改为对**正在跑的这一条**过渡调用 Animation.finish()——它把过渡当场推进到终点并派发
// transitionend，元素直接是终态。吸附哪些属性由 SNAPPED_PROPERTIES 显式列出
// （transform / translate / scale），透明度那条从头到尾没被碰过。这样「只吸附位移与
// 缩放」是代码过滤出来的事实，不依赖某条 CSS 变量没有被写错，也不必和组件样式表比特异性。
//
// 六、为什么要把元素上所有在跑的位移过渡一起收掉
// 只收新起的那一条会留下「只差 1px 却要继续跑完时长」的尾巴——被打断的那条进场仍在
// 往 0 走（弹簧过冲段还会走到负值）。实测：不这么做，第二段退场会残留
// 0.18 → -0.65 的一串帧，正是规格点名的失败模式。

/** 200ms 内二次切换触发吸附（规格原文）。 */
export const SNAP_WINDOW_MS = 200

/** 只吸附位移与缩放：透明度不能被这条规则碰到（快速切换时频闪是正确反馈）。 */
const SNAPPED_PROPERTIES = new Set(['transform', 'translate', 'scale'])

/**
 * 计入时钟的属性：吸附名单 + 透明度。
 * 收透明度是因为它和位移是同一组过渡的两条，它的起止同样标志「这个面在动」；
 * 却不吸附它——两个集合的差别就是这条规则的语义。颜色、背景色这类子元素悬停过渡
 * 不在名单里，不会把时钟带热（否则鼠标划过菜单项就会吸附掉进场）。
 */
const TRACKED_PROPERTIES = new Set([...SNAPPED_PROPERTIES, 'opacity'])

/** 与 DOM 无关的纯判定：上一次动效有动静的时刻到现在，是否还在吸附窗口内。 */
export function shouldSnap(lastActivityAt: number, now: number): boolean {
  if (!(lastActivityAt > 0)) return false
  return now - lastActivityAt <= SNAP_WINDOW_MS
}

export function isSnappedProperty(property: string): boolean {
  return SNAPPED_PROPERTIES.has(property)
}

export function isTrackedProperty(property: string): boolean {
  return TRACKED_PROPERTIES.has(property)
}

// Vue 的过渡类：motion-<面>-enter-active / -leave-to / -move ……
const TRANSITION_CLASS = /^motion-(.+)-(?:enter|leave)-(?:active|from|to)$/
const MOVE_CLASS = /^motion-(.+)-move$/

/** 同一动效面内区分逻辑实例的键；挂在动效根节点上，只对需要分账的面生效。 */
const MOTION_KEY_ATTRIBUTE = 'data-motion-key'

/** 只在进场过渡上生效的免吸附标记；用于「换了一张新卡」这类不应吸附的切换。 */
const SKIP_SNAP_ATTRIBUTE = 'data-motion-skip-snap'

const ENTER_TRANSITION_CLASS = /(?:^|\s)motion-.+-enter-(?:active|from|to)(?:\s|$)/

/** Vue 的进场过渡类（任意动效面）。 */
export function isEnterTransitionClass(className: string): boolean {
  return ENTER_TRANSITION_CLASS.test(className)
}

/** 从一个元素的类名里取动效面；不是过渡类则返回 null。 */
export function motionFamily(className: string): string | null {
  for (const name of className.split(/\s+/)) {
    const transition = TRANSITION_CLASS.exec(name)
    if (transition !== null) return `motion-${transition[1]}`
    const move = MOVE_CLASS.exec(name)
    if (move !== null) return `motion-${move[1]}`
  }
  return null
}

/**
 * 动效面的时钟键。带实例键时把同一个面拆成多条时钟（如不同用户的资料卡）；
 * 不带时仍是原来的面键，菜单、Toast 等行为不变。
 */
export function motionFace(family: string, key: string | null | undefined): string {
  return key ? `${family}:${key}` : family
}

/**
 * 元素自身或祖先身上的动效面键。实例键取该节点上的 data-motion-key——
 * 键和过渡类必须挂在同一个节点。
 */
export function nearestMotionFace(element: Element | null): string | null {
  let node: Element | null = element
  while (node !== null) {
    const family = motionFamily(node.className ?? '')
    if (family !== null) return motionFace(family, node.getAttribute(MOTION_KEY_ATTRIBUTE))
    node = node.parentElement
  }
  return null
}

type SnappedTransition = CSSTransition & { transitionProperty?: string }

/**
 * 把元素上正在跑的位移/缩放过渡推进到终点。返回被吸附掉的属性名。
 * 透明度即使正在跑也不在名单里，原样继续。
 */
export function snapRunningTransitions(element: Element): string[] {
  const snapped: string[] = []
  for (const animation of element.getAnimations()) {
    const property = (animation as SnappedTransition).transitionProperty
    if (property === undefined || !isSnappedProperty(property)) continue
    // 刚在 transitionrun 里起跑的那一条可能还是 pending（要等下一帧才 running），
    // 但 finish() 对 pending 同样有效——跳过它就等于二次切换那一下不吸附。
    if (animation.playState === 'finished' || animation.playState === 'idle') continue
    // finish() 把过渡推到终点并派发 transitionend：元素当场就是终态，
    // 不会留一段「只差 1px 却要跑满时长」的尾巴。
    animation.finish()
    snapped.push(property)
  }
  return snapped
}

/**
 * 读一条过渡自己的时长（毫秒）。列表按 transition-property 的下标对齐：
 * 浏览器会把 transition-duration 的列表按同样的顺序给出，下标对不上就会读到别的属性的时长。
 */
export function transitionDurationMs(element: Element, property: string): number {
  const style = getComputedStyle(element)
  const properties = style.transitionProperty.split(',').map((name) => name.trim())
  const durations = style.transitionDuration.split(',').map((name) => name.trim())
  if (durations.length === 0) return 0
  const index = properties.indexOf(property)
  const raw = durations[(index < 0 ? 0 : index) % durations.length] ?? '0s'
  const value = Number.parseFloat(raw)
  if (!Number.isFinite(value)) return 0
  return raw.endsWith('ms') ? value : value * 1000
}

export function createMotionSnap() {
  // 键是动效面（可带实例键，如资料卡按用户），值是「这个面上一次位移/缩放动效的结束时刻」。
  // 条目数 = 页面用到的动效面数量 + 看过的资料卡用户数；后者每位一条，不随开关次数增长。
  //
  // 结束时刻两条路各写一半，缺一不可：
  //  · transitionend / transitioncancel 到了 —— 用事件自带的 timeStamp，最准；
  //  · 没到 —— 用「开始时刻 + 时长」推算。离场时 Vue 会用 whenTransitionEnds 的兜底
  //    定时器把元素摘掉，真实的 transitionend 排在同一个任务后面派发，元素已经不在文档里，
  //    事件再也到不了 document（实测：离场那一条永远等不到 end，时钟停在场场进场，
  //    于是「关掉后立刻重开」被判成 700ms 前的旧动效，吸附不触发）。
  const lastEnded = new Map<string, number>()

  // 元素 → 它的动效面。必须在 transitionrun 那一刻记住：Vue 会在过渡结束时先摘掉
  // enter/leave 类再让 transitionend 冒出来（实测：405ms 的 transform 结束时元素上
  // 只剩 account-menu），届时按类名反查会返回 null，结束就记不上账。
  const familyOf = new WeakMap<Element, string>()

  const recordEnd = (family: string, at: number) => {
    const previous = lastEnded.get(family) ?? 0
    if (at > previous) lastEnded.set(family, at)
  }

  // 真实结局到达时直接覆盖：开始时推算的「结束时刻」可能因为被吸附（finish() 让过渡
  // 当场结束）而落在未来，留着它会把之后每一次切换都误判成窗口内。
  const settleEnd = (family: string, at: number) => {
    lastEnded.set(family, at)
  }

  const record = (event: Event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const property = (event as TransitionEvent).propertyName
    if (!isTrackedProperty(property)) return

    if (event.type === 'transitionrun') {
      const family = nearestMotionFace(target)
      if (family === null) return
      familyOf.set(target, family)
      // 卡片切换的进场带 data-motion-skip-snap：本次跳过吸附，但后面照样记结束时刻，
      // 让这张卡自己的快速关闭仍按原规则吸附。
      const className = target.getAttribute('class') ?? ''
      const skipEnterSnap = isEnterTransitionClass(className) && target.closest(`[${SKIP_SNAP_ATTRIBUTE}]`) !== null
      // 判据只有一条：上一次位移/缩放动效「结束」在 200ms 内（还没结束当然也算）。
      // 这正是规格说的「用过渡结束的时间戳判断，不轮询」。
      const previous = lastEnded.get(family) ?? 0
      if (!skipEnterSnap && shouldSnap(previous, performance.now())) snapRunningTransitions(target)
      return
    }

    // 只有位移与缩放参与时钟：透明度是同一组过渡的另一条，它的起止不对应「位移有没有
    // 跑完」；把它算进去会让 160ms 的淡入淡出把 405ms 的弹簧提前判结束。
    if (!isSnappedProperty(property)) return
    const family = familyOf.get(target) ?? nearestMotionFace(target)
    if (family === null) return

    if (event.type === 'transitionstart') {
      // 开始时就把「结束时刻」记上（事件自带的 timeStamp + 这条过渡自己的时长）。
      // 真正的 end 到了会覆盖成更准的值（recordEnd 取较大值，不会倒退）。
      recordEnd(family, event.timeStamp + transitionDurationMs(target, property))
      return
    }
    settleEnd(family, event.timeStamp)
  }

  let listening = false
  const ensureListener = () => {
    if (listening || typeof document === 'undefined') return
    listening = true
    // 捕获阶段：过渡事件不冒泡。target 就是被过渡的元素本身，capture 只是保证
    // 不会因为某天有人在中间层 stopPropagation 而漏听。
    for (const type of ['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel']) {
      document.addEventListener(type, record, true)
    }
  }

  return { ensureListener, lastEnded }
}

let singleton: ReturnType<typeof createMotionSnap> | null = null

/** 应用内共用一个吸附器（一份时间戳表）。 */
export function motionSnap() {
  singleton ??= createMotionSnap()
  return singleton
}
