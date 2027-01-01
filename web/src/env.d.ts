/// <reference types="vite/client" />

import type { DesktopApplicationAudioBridge } from './audio/applicationAudioBridge'
import type { DesktopVoiceOverlayBridge } from './audio/voiceOverlayBridge'

declare global {
  interface Window {
    desktopApplicationAudio?: DesktopApplicationAudioBridge
    desktopVoiceOverlay?: DesktopVoiceOverlayBridge
    /** Injected by the Android shell via addJavascriptInterface so the web app can report itself as android. */
    celeryShell?: {
      platform: () => string
      version: () => string
      /** Present only on newer Android shells; callers must optional-chain it. */
      setVoiceSessionState?: (active: boolean, label: string) => void
      /** Present only on newer Android shells; callers must prefer it and fall back to setVoiceSessionState. */
      setVoiceSessionDetails?: (active: boolean, title: string, subtitle: string) => void
      /** Present only on newer Android shells; opens the shell's keep-alive guide. */
      openKeepAliveSettings?: () => void
    }
  }
}
