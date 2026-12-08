// 浮层定位用的**布局盒子**尺寸。
//
// 为什么不能用 getBoundingClientRect()：进场过渡会给根元素套 scale(.96)，而 rect 量的是
// **渲染后**的盒子——240×327 会量成 235×320。弹层按触发点算坐标时用这个尺寸，算出来的
// 位置就偏低、偏左（实测账户菜单低 6.53px、align=end 的服务器操作菜单左偏 4.4px）。
// offsetWidth/offsetHeight 是布局盒子，不受 transform 影响。
//
// 这一条被六处浮层共用（账户 / 服务器 / 频道 / 消息 / 语音参与者操作菜单、个人信息卡片），
// 集中在这里，免得以后有人只改一处、其余五处继续偏差。
export function layoutBoxOf(element: Element | null | undefined): { width: number, height: number } | null {
  if (!(element instanceof HTMLElement)) return null
  return { width: element.offsetWidth, height: element.offsetHeight }
}
