//! Guide: docs/testing.md
package app.agentbridge;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.view.ViewGroup;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import java.util.ArrayList;

/** Disposable emulator only. Layout probes never change global display settings. */
public final class ScanPanelProbe {
    // Read the composited reticle on the disposable emulator. Some drivers
    // return transparent black from TextureView.getBitmap even during live video.
    private static boolean lit(Bitmap frame,Rect area){
        if(!new Rect(0,0,frame.getWidth(),frame.getHeight()).contains(area))return false;
        int bright=0;
        for(int y=0;y<16;y++)for(int x=0;x<16;x++){
            int pixel=frame.getPixel(area.left+x*area.width()/16,area.top+y*area.height()/16);
            int light=3*Color.red(pixel)+6*Color.green(pixel)+Color.blue(pixel);
            if(light>240&&++bright>=8)return true;
        }
        return false;
    }

    public static void expectPreview(Instrumentation owner,Activity app)throws Exception{
        long deadline=android.os.SystemClock.uptimeMillis()+20000;
        while(android.os.SystemClock.uptimeMillis()<deadline){
            Rect sample=new Rect();
            owner.runOnMainSync(()->{
                ViewGroup root=app.findViewById(android.R.id.content);
                View top=root.getChildAt(root.getChildCount()-1);
                if(!(top instanceof ScanPanel)||!top.hasWindowFocus())return;
                ScanPanel panel=(ScanPanel)top;
                if(panel.side<=0||!panel.preview.isAvailable()||!panel.getGlobalVisibleRect(sample))return;
                sample.inset(sample.width()/3,sample.height()/3);
            });
            if(!sample.isEmpty()){
                Bitmap frame=owner.getUiAutomation().takeScreenshot();
                if(frame!=null){
                    try{if(lit(frame,sample))return;}finally{frame.recycle();}
                }
            }
            Thread.sleep(350);
        }
        throw new AssertionError("no camera frame");
    }

    public static void check(Context host){
        for(float scale:new float[]{1,2}){
            Configuration config=new Configuration();
            config.fontScale=scale;
            Context context=host.createConfigurationContext(config);
            float density=context.getResources().getDisplayMetrics().density;
            ScanPanel panel=new ScanPanel(context,v->{},v->{});
            for(int[] size:new int[][]{{320,568},{568,290},{320,280},{393,852}})
            for(boolean dark:new boolean[]{false,true,false}){
                panel.lighting(dark);
                int w=Math.round(size[0]*density),h=Math.round(size[1]*density);
                panel.measure(View.MeasureSpec.makeMeasureSpec(w,View.MeasureSpec.EXACTLY),
                              View.MeasureSpec.makeMeasureSpec(h,View.MeasureSpec.EXACTLY));
                panel.layout(0,0,w,h);
                // A matching camera aspect and resolution give a 1:1 crop.
                panel.transform(w,h,w,h,0);
                int side=panel.side;
                if(side<90*density)throw new AssertionError("scan region collapsed");
                ArrayList<Rect> used=new ArrayList<>();
                used.add(new Rect((w-side)/2,(h-side)/2,(w+side)/2,(h+side)/2));
                boolean heading=false;
                for(int i=0;i<panel.getChildCount();i++){
                    View child=panel.getChildAt(i);
                    if(!(child instanceof TextView)||child.getVisibility()!=View.VISIBLE)continue;
                    TextView label=(TextView)child;
                    if((dark?"检查相机开关":"扫码配对").contentEquals(label.getText()))heading=true;
                    Rect r=new Rect();
                    label.getHitRect(r);
                    if(!new Rect(0,0,w,h).contains(r)||label.getLayout().getHeight()>r.height())
                        throw new AssertionError("scanner clips "+label.getText());
                    if(label instanceof Button&&Math.min(r.width(),r.height())<Math.round(48*density))
                        throw new AssertionError("scanner button too small");
                    for(Rect prev:used)if(Rect.intersects(prev,r))
                        throw new AssertionError("scanner overlap "+label.getText());
                    used.add(r);
                }
                if(!heading)throw new AssertionError("missing scan or lighting guidance");
            }
        }
    }
}
