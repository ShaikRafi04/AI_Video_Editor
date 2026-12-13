import { contextBridge, ipcRenderer } from 'electron';
import { PING_CHANNEL, pingResponseSchema, type AveApi } from '../shared/ipc';

const api: AveApi = {
  ping: async () => pingResponseSchema.parse(await ipcRenderer.invoke(PING_CHANNEL)),
};

contextBridge.exposeInMainWorld('api', api);
