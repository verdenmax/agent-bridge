import { asset } from '@kit.AssetStoreKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { call } from 'libbridge.so';

// Distinct, unsynchronised keys. A read error must never replace a pairing.
async function secret(name: string): Promise<Uint8Array> {
  const alias = new util.TextEncoder().encodeInto(name);
  const query: asset.AssetMap = new Map();
  query.set(asset.Tag.ALIAS, alias);
  query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
  try {
    const matches = await asset.query(query);
    const value = matches[0]?.get(asset.Tag.SECRET);
    if (!(value instanceof Uint8Array) || value.length !== 32) {
      throw new Error('DEVICE_STORAGE');
    }
    return value;
  } catch (e) {
    if ((e as BusinessError).code !== asset.ErrorCode.NOT_FOUND) {
      throw new Error('DEVICE_STORAGE');
    }
  }
  try {
    const key = (await cryptoFramework.createRandom().generateRandom(32)).data;
    const create: asset.AssetMap = new Map();
    create.set(asset.Tag.ALIAS, alias);
    create.set(asset.Tag.SECRET, key);
    create.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_UNLOCKED);
    await asset.add(create);
    return key;
  } catch {
    throw new Error('DEVICE_STORAGE');
  }
}

export class Device {
  private identity?: Promise<Uint8Array>;
  private storage?: Promise<Uint8Array>;
  private generation: number = 0;
  private saving: Promise<void> = Promise.resolve();

  private async key(local: boolean): Promise<Uint8Array> {
    let pending = local ? this.storage : this.identity;
    if (!pending) {
      pending = secret(local ? 'agentbridge.cache.v1' : 'agentbridge.iroh.v1');
      if (local) this.storage = pending;
      else this.identity = pending;
    }
    try {
      return await pending;
    } catch {
      if (local && pending === this.storage) this.storage = undefined;
      if (!local && pending === this.identity) this.identity = undefined;
      throw new Error('DEVICE_STORAGE');
    }
  }

  // Order address book edits, offline erasure and cache writes, independently
  // of the transport. The page cannot choose the directory or the key.
  store(root: string, raw: string): Promise<string> {
    const operation = this.saving.then(async (): Promise<string> => {
      return call(await this.key(true), raw, root, false);
    });
    this.saving = operation.then(() => {}, () => {});
    return operation;
  }

  async send(raw: string, reset: boolean): Promise<string> {
    if (reset) this.generation++;
    const generation = this.generation;
    const start = Date.now();
    const key = await this.key(false);
    if (generation !== this.generation || (!reset && Date.now()-start >= 3500)) {
      throw new Error('OFFLINE');
    }
    return call(key, raw, '', reset);
  }

  retire(): void {
    if (this.identity) {
      this.send('{"action":"disconnect"}', true).catch(() => {});
    }
    this.identity = undefined;
    this.storage = undefined;
  }
}
