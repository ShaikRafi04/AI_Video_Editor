/// <reference types="vite/client" />
import type { AveApi } from '../../shared/ipc';

declare global {
  interface Window {
    readonly api: AveApi;
  }
}

export {};
