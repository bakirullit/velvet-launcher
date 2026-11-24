/// <reference types="vite/client" />
import type { VelvetBridge } from '../preload/index'

declare global {
  interface Window {
    velvet: VelvetBridge
  }
}

