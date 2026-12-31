import { common, bundleManager } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { picker } from '@kit.CoreFileKit';
import { http } from '@kit.NetworkKit';
import { Device } from '../Device';
import { Exports } from '../Exports';

interface AppInfo {
  name: string;
  version: string;
}

interface Request {
  id: number;
  action: string;
  url?: string;
  text?: string;
  format?: string;
  name?: string;
  token?: string;
  data?: string;
  offset?: number;
  finish?: boolean;
}

function fail(code: string): string {
  return JSON.stringify({ ok: false, error: code });
}

function ok(value: string | boolean = true): string {
  return JSON.stringify({ ok: true, data: value });
}

const PAGE: string = 'resource://rawfile/ui/index.html';
const FEED: string = 'https://github.com/verdenmax/agent-bridge/releases.atom';

class Shell {
  private device = new Device();
  private exports = new Exports();
  private scanning = false;
  private session = 0;
  private owned = false;
  private context?: common.UIAbilityContext;
  private controller?: webview.WebviewController;

  enter(context: common.UIAbilityContext, controller: webview.WebviewController, url: string): void {
    if (this.owned) this.leave();
    this.session++;
    this.context = context;
    this.controller = controller;
    this.owned = url === PAGE;
  }

  leave(): void {
    this.session++;
    this.owned = false;
    this.context = undefined;
    this.controller = undefined;
    this.device.retire();
    this.exports.cancel();
  }

  // Only post is exposed to ArkWeb. Replies are quoted strings, never code.
  post(raw: string): void {
    if (!this.owned || typeof raw !== 'string' || raw.length > 642*1024) return;
    let request: Request;
    try {
      request = JSON.parse(raw) as Request;
    } catch {
      return;
    }
    if (!request || !Number.isSafeInteger(request.id) || request.id <= 0) return;
    const id = request.id;
    const session = this.session;
    const deliver = (reply: string): void => {
      if (!this.owned || this.session !== session || !this.controller) return;
      if (this.controller.getUrl() !== PAGE) return;
      const code = 'window.bridgeResult(' + id + ',JSON.parse(' + JSON.stringify(reply) + '))';
      this.controller.runJavaScript(code).catch(() => {});
    };
    this.handle(raw, request).then(deliver, (e: Error) => {
      deliver(fail(e.message === 'DEVICE_STORAGE' ? 'DEVICE_STORAGE' : 'OFFLINE'));
    }).catch(() => {});
  }

  private async handle(raw: string, req: Request): Promise<string> {
    const context = this.context;
    if (!context) return fail('OFFLINE');
    switch (req.action) {
      case 'identity':
      case 'rpc':
        return this.device.send(raw, false);
      case 'disconnect':
        this.exports.cancel();
        return this.device.send(raw, true);
      case 'load':
      case 'save':
      case 'forget':
      case 'takeTour':
      case 'historyCache':
      case 'fileCache':
        return this.device.store(context.filesDir, raw);
      case 'scan':
        if (this.scanning) return fail('BUSY');
        this.scanning = true;
        try {
          const scan = await scanBarcode.startScanForResult(context, {
            scanTypes: [scanCore.ScanType.QR_CODE], enableMultiMode: false, enableAlbum: false
          });
          return scan.originalValue.length <= 16384 ? ok(scan.originalValue) : fail('BAD_TICKET');
        } catch (e) {
          return fail((e as BusinessError).code === 1000500002 ? 'CANCELLED' : 'CAMERA_PREVIEW');
        } finally {
          this.scanning = false;
        }
      case 'appInfo':
        const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
        const app: AppInfo = { name: 'Agent Bridge', version: 'v' + info.versionName };
        return JSON.stringify({ok: true, data: app});
      case 'releases':
        const httpClient = http.createHttp();
        try {
          const response = await httpClient.request(FEED, {
            expectDataType: http.HttpDataType.STRING, connectTimeout: 10000, readTimeout: 15000,
            maxLimit: 1048576, usingCache: false
          });
          return response.responseCode === 200 ? ok(response.result as string) : fail('UPDATE_FAILED');
        } catch {
          return fail('UPDATE_FAILED');
        } finally {
          httpClient.destroy();
        }
      case 'openLink':
        if (!req.url || !/^https?:\/\/[^\s/@\\]+(\/[^\s]*)?$/.test(req.url)) return fail('BAD_INPUT');
        await context.openLink(req.url);
        return ok();
      case 'shareMessage':
        if (!req.text || req.format !== 'text') return fail('BAD_INPUT');
        try {
          await this.exports.text(context, req.text);
          return ok();
        } catch {
          return fail('SHARE_FAILED');
        }
      case 'savePart':
        try {
          await this.exports.part(context, req.token, req.name, req.offset, req.data, req.finish);
          return ok();
        } catch (e) {
          return fail((e as Error).message === 'CANCELLED' ? 'CANCELLED' : 'SAVE_FAILED');
        }
      case 'cancelSave':
        this.exports.cancel(req.token);
        return ok();
      default:
        return fail('UNSUPPORTED');
    }
  }
}

@Entry
@Component
struct Index {
  private controller = new webview.WebviewController();
  private shell = new Shell();
  private context = this.getUIContext().getHostContext() as common.UIAbilityContext;

  aboutToDisappear(): void {
    this.shell.leave();
  }

  onBackPress(): boolean {
    this.controller.runJavaScript('Boolean(window.bridgeBack?.())').then((handled: string) => {
      if (handled !== 'true') this.context.moveAbilityToBackground();
    }).catch(() => {});
    return true;
  }

  private async select(event: OnShowFileSelectorEvent): Promise<void> {
    let files: string[] = [];
    try {
      const chooser = new picker.DocumentViewPicker(this.context);
      files = await chooser.select({ maxSelectNumber: 8 });
    } catch {}
    event.result.handleFileList(files);
  }

  build() {
    Stack() {
      Web({ src: $rawfile('ui/index.html'), controller: this.controller })
        .width('100%')
        .height('100%')
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .blockNetwork(true)
        .fileAccess(false)
        .javaScriptProxy({ object: this.shell, name: 'HarmonyBridge', methodList: ['post'], controller: this.controller })
        .onOverrideUrlLoading((request: WebResourceRequest) => request.getRequestUrl() !== PAGE)
        .onPageBegin(event => this.shell.enter(this.context, this.controller, event.url))
        .onShowFileSelector((event: OnShowFileSelectorEvent) => {
          this.select(event);
          return true;
        })
        .keyboardAvoidMode(WebKeyboardAvoidMode.RESIZE_CONTENT)
    }
  }
}
