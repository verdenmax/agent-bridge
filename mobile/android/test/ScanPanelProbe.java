//! Guide: docs/testing.md
package app.agentbridge;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import java.util.ArrayList;

/** Lay out the real view offscreen. No camera or global font change. */
public final class ScanPanelProbe {
    public static void check(Context host){
        for(float scale:new float[]{1,2}){
            Configuration config=new Configuration();
            config.fontScale=scale;
            Context context=host.createConfigurationContext(config);
            float density=context.getResources().getDisplayMetrics().density;
            ScanPanel panel=new ScanPanel(context,v->{},v->{});
            for(int[] size:new int[][]{{320,568},{568,290},{393,852}}){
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
                for(int i=0;i<panel.getChildCount();i++){
                    View child=panel.getChildAt(i);
                    if(!(child instanceof TextView)||child.getVisibility()!=View.VISIBLE)continue;
                    TextView label=(TextView)child;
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
            }
        }
    }
}
