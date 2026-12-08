// 资料卡「这一次打开」走哪条动效路径（票 14 / 16）。
//
// 判定原本是 AppShell 里三行内联布尔式，已经改错过两次（一次让旧卡被冻进旧快照，
// 一次让同一张卡的弹簧白丢）。抽成纯函数的理由只有一个：它有三个互相纠缠的输入，
// 只有能直接写用例的形态才守得住。
//
// 判据是「此刻页面上还留着多少这次打开的痕迹」：
//
//  ① 一次全新的展开——没有任何卡、也没有刚关过的卡 → 共享元素（头像 → 卡片内头像）。
//  ② 页面上还开着一张卡 → 不起视图转场。两张卡要各自收回/弹出，塞进一次转场会把
//     正在退场的旧卡冻进旧快照。
//  ③ 旧卡的节点还在文档里（pointerdown 已把它送进 120ms 退场，click 才走到这里）→
//     同上，视图转场只拍一次旧图，会把没退完的卡冻住。
//  ④ 400ms 内刚关掉的是别人 → 同样按换卡处理：那次关闭可能已经被吸附成一帧、
//     节点在 click 前就离开了文档，只有「最近关过谁」这条线索还在。
//
// ④ 反过来不成立：**最近关掉的是同一个人**时不算换卡。同一张卡换个触发点重开
// （成员栏 → 聊天记录里的头像）是「这张卡又弹了一次」，不是「换了另一个人的卡」。
// 实测（Chromium，票 16）：把换触发点算进换卡，新卡的 transform 会被按 userId
// 分账的上一张卡时钟吸附，声明 405ms 的弹簧只跑 15ms，观感只剩淡入。

/** 卡片切换的判定窗口。pointerdown 把旧卡送进 120ms 退场，click 才打开新卡；留足余量。 */
export const PROFILE_CARD_SWITCH_WINDOW_MS = 400

/** 这一次打开时，页面上与卡片相关的既有事实。全部由调用方现取，本模块不碰 DOM。 */
export type ProfileCardOpenInput = {
  /** 这次要打开的卡片属于谁。 */
  userId: number
  /** 判定时刻（`performance.now()`）。 */
  now: number
  /** 打开前是否已经开着一张卡（`profileCard.value !== null`）。 */
  cardOpen: boolean
  /** 打开前文档里是否还挂着卡片节点（`profileCardElement(document) !== null`）。 */
  cardMounted: boolean
  /** 最近一次关闭的卡片（谁、什么时候）。没关闭过就是 null。 */
  lastClosed: { userId: number; at: number } | null
}

/**
 * true = 这次打开是一次「切换」：走普通锚点浮层（motion-popover）的收回与弹出，
 * **并且**本次进场挂 `data-motion-skip-snap` 跳过吸附时钟。
 *
 * 两件事绑在同一个判据上不是偷懒：会走到「切换」这一档的那几次打开，页面上必然还留着
 * 上一张卡的动效痕迹，那条按 userId 分账的旧时钟就在 200ms 窗口里；不跳过吸附，
 * 新卡的弹簧会被一帧推到终点。反过来，「全新展开」那一路由视图转场接管，
 * 根本没有 CSS 进场可吸附。
 */
export function isProfileCardSwitch(input: ProfileCardOpenInput): boolean {
  if (input.cardOpen || input.cardMounted) return true
  const lastClosed = input.lastClosed
  if (lastClosed === null) return false
  if (lastClosed.userId === input.userId) return false
  const elapsed = input.now - lastClosed.at
  // 时钟异常（now 跑到 at 之前）按窗口内处理：宁可少一次共享元素，也不要弹出一张
  // 会被冻住的卡。
  if (Number.isNaN(elapsed)) return false
  return elapsed <= PROFILE_CARD_SWITCH_WINDOW_MS
}
