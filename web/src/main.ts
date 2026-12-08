import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import './styles/index.css'
import { useThemeStore } from './stores/theme'
import { motionSnap } from './utils/motion-snap'

// 吸附（票 08）：过渡事件是唯一的时钟来源，进应用时挂一次监听。
// 放在这里而不是某个组件里：它是全应用共用的打断策略，与某个面的挂载周期无关。
motionSnap().ensureListener()

const app = createApp(App)
const pinia = createPinia()
app.use(pinia)
useThemeStore().initialize()
app.mount('#app')
