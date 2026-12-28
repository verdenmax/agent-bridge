//! Guide: docs/testing.md
package app.agentbridge;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.view.ViewGroup;
import java.util.concurrent.atomic.AtomicBoolean;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import java.util.ArrayList;

/** Disposable emulator only. Layout probes never change global display settings. */
public final class ScanPanelProbe {
    private static boolean lit(Bitmap frame){
        // Use luminance across several samples, not a single hot pixel.
        int count=0;
        for(int y=0;y<16;y++)for(int x=0;x<16;x++){
            int pixel=frame.getPixel(x,y);
            int light=3*Color.red(pixel)+6*Color.green(pixel)+Color.blue(pixel);
            if(light>24*10&&++count>=8)return true;
        }
        return false;
    }

    // An open panel alone does not prove the camera delivered a visible frame.
    public static void expectPreview(Instrumentation owner,Activity app)throws Exception{
        AtomicBoolean visible=new AtomicBoolean();
        for(int attempt=0;attempt<60;attempt++){
            owner.runOnMainSync(()->{
                ViewGroup root=app.findViewById(android.R.id.content);
                View top=root.getChildAt(root.getChildCount()-1);
                if(!(top instanceof ScanPanel))return;
                ScanPanel panel=(ScanPanel)top;
                if(panel.side<=0||!panel.preview.isAvailable())return;
                Bitmap frame=panel.preview.getBitmap(16,16);
                if(frame==null)return;
                try{visible.set(lit(frame));}finally{frame.recycle();}
            });
            if(visible.get())return;
            Thread.sleep(250);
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
