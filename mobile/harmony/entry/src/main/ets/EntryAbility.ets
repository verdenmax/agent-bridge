import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';

export default class EntryAbility extends UIAbility {
  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    try {
      const win = stage.getMainWindowSync();
      // ArkUI owns both safe areas. The page consumes the remaining height.
      await win.setWindowLayoutFullScreen(false);
      await win.setWindowSystemBarProperties({
        statusBarColor: '#FFFFFF', navigationBarColor: '#FFFFFF',
        isStatusBarLightIcon: false, isNavigationBarLightIcon: false
      });
    } catch {
      // Some window modes reserve system bar styling. Keep the system default.
    }
    try {
      await stage.loadContent('pages/Index');
    } catch {
      console.error('Agent Bridge could not open the local page');
    }
  }
}
