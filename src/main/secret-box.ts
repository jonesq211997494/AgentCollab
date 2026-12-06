// 桌面版保存「登录与 API」里的密钥用的加密：Electron 的 safeStorage
// （Windows 用 DPAPI，macOS 用钥匙串，Linux 用 GNOME 钥匙串 / KWallet）。
// Linux 上没有可用的钥匙串时，退回到 Chromium 的固定密钥（只是混淆）；连这个也用不了就明文保存（文件权限 600）。
// 界面上会写明是哪一种。要等应用就绪后才能用。
import { app, safeStorage } from 'electron';
import { plainBox, type SecretBox } from '../core/secrets';

let box: SecretBox | undefined;

export function electronSecretBox(): SecretBox {
  if (box) return box;
  if (!app.isReady()) throw new Error('应用还没有就绪');
  let storage: SecretBox['storage'] = 'keychain';
  if (process.platform === 'linux') {
    const backend = safeStorage.getSelectedStorageBackend();
    if (backend === 'basic_text' || backend === 'unknown') storage = 'basic';
    if (!safeStorage.isEncryptionAvailable()) {
      safeStorage.setUsePlainTextEncryption(true);
      storage = 'basic';
    }
  }
  if (!safeStorage.isEncryptionAvailable()) {
    console.error('[密钥] 系统的加密服务用不了，「登录与 API」里的密钥改为明文保存（文件权限 600）');
    box = plainBox;
    return box;
  }
  box = {
    storage,
    encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
    decrypt: (s) => safeStorage.decryptString(Buffer.from(s, 'base64')),
  };
  return box;
}
