import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { systemShare } from '@kit.ShareKit';
import { uniformTypeDescriptor } from '@kit.ArkData';
import { util } from '@kit.ArkTS';

class Transfer {
  token: string;
  name: string;
  size: number = 0;
  parts: Uint8Array[] = [];

  constructor(token: string, name: string) {
    this.token = token;
    this.name = name;
  }
}

// No public paths, files or automatic downloads. Only the final chunk can
// open a system picker. A late cancellation belongs to one transfer.
export class Exports {
  private active?: Transfer;

  cancel(token?: string): void {
    if (!token || this.active?.token === token) this.active = undefined;
  }

  async text(context: common.UIAbilityContext, text: string): Promise<void> {
    const data = new systemShare.SharedData({ utd: uniformTypeDescriptor.UniformDataType.PLAIN_TEXT, content: text });
    try {
      await new systemShare.ShareController(data).show(context, {});
    } catch {
      throw new Error('SHARE_FAILED');
    }
  }

  async part(context: common.UIAbilityContext, token?: string, name?: string,
    offset?: number, data?: string, finish?: boolean): Promise<void> {
    if (!token || !/^[0-9a-f]{32}$/.test(token) || !name || /[/\\\x00-\x1f]/.test(name) ||
        name === '.' || name === '..' || data === undefined || data.length > 43692 ||
        typeof finish !== 'boolean') throw new Error('BAD_INPUT');
    if (offset === 0) this.active = new Transfer(token, name);
    const tx = this.active;
    if (!tx || tx.token !== token || tx.name !== name || offset !== tx.size) throw new Error('BAD_INPUT');
    const bytes = data ? new util.Base64Helper().decodeSync(data) : new Uint8Array(0);
    if (bytes.length > 32768 || tx.size + bytes.length > 64*1024*1024 || (!finish && !bytes.length)) {
      this.cancel(token);
      throw new Error('BAD_INPUT');
    }
    tx.size += bytes.length;
    tx.parts.push(bytes);
    if (!finish) return;
    // A device switch or cancellation may arrive while the system picker is open.
    try {
      const paths = await new picker.DocumentViewPicker(context).save({ newFileNames: [name] });
      if (!paths.length || tx !== this.active) throw new Error('CANCELLED');
      const file = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        for (const block of tx.parts) {
          if (tx !== this.active) throw new Error('CANCELLED');
          if (block.length && await fs.write(file.fd, block.slice().buffer) !== block.length) {
            throw new Error('SAVE_FAILED');
          }
        }
      } finally {
        await fs.close(file);
      }
    } catch (e) {
      if ((e as Error).message === 'CANCELLED') throw new Error('CANCELLED');
      throw new Error('SAVE_FAILED');
    } finally {
      if (tx === this.active) this.active = undefined;
    }
  }
}
