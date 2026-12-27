//! Guide: docs/components/clients.md
package app.agentbridge;

import android.content.Context;
import android.graphics.*;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.*;
import android.widget.*;

/** Camera preview and controls live inside the window's safe area. */
final class ScanPanel extends FrameLayout {
    final TextureView preview;
    private final TextView title,hint;
    private final Button paste;
    private final Guide guide;
    private final float density;

    ScanPanel(Context context, OnClickListener close, OnClickListener manual){
        super(context);
        density=getResources().getDisplayMetrics().density;
        setBackgroundColor(Color.BLACK);
        preview=new TextureView(context);
        addView(preview);
        guide=new Guide(context);
        addView(guide);
        title=label("扫码配对",18);
        title.setTypeface(Typeface.DEFAULT,Typeface.BOLD);
        if(android.os.Build.VERSION.SDK_INT>=28)title.setAccessibilityHeading(true);
        addView(title,position(-2,48,Gravity.CENTER_HORIZONTAL|Gravity.TOP,8));
        Button cancel=action("×",0x55000000,Color.WHITE,close);
        cancel.setTextSize(30);
        cancel.setContentDescription("取消扫码");
        LayoutParams left=position(48,48,Gravity.START|Gravity.TOP,8);
        left.setMarginStart(dp(12));
        addView(cancel,left);
        hint=label("将电脑上的配对二维码放入框内",15);
        addView(hint,position(-1,44,Gravity.CENTER_HORIZONTAL|Gravity.TOP,0));
        paste=action("粘贴配对信息",0xfff6f6f6,0xff191919,manual);
        paste.setPadding(dp(26),0,dp(26),0);
        addView(paste,position(-2,52,Gravity.CENTER_HORIZONTAL|Gravity.BOTTOM,20));
    }

    private int dp(float n){return Math.round(n*density);}
    private LayoutParams position(int w,int h,int gravity,int margin){
        LayoutParams p=new LayoutParams(w<0?w:dp(w),dp(h),gravity);
        if((gravity&Gravity.VERTICAL_GRAVITY_MASK)==Gravity.TOP)p.topMargin=dp(margin);
        else p.bottomMargin=dp(margin);
        return p;
    }
    private TextView label(String text,int size){
        TextView label=new TextView(getContext());
        label.setText(text);label.setTextColor(Color.WHITE);label.setGravity(Gravity.CENTER);
        label.setTextSize(size);label.setShadowLayer(dp(4),0,1,0x99000000);
        return label;
    }
    private Button action(String text,int color,int foreground,OnClickListener listener){
        Button button=new Button(getContext());
        GradientDrawable fill=new GradientDrawable();
        fill.setColor(color);fill.setCornerRadius(dp(28));
        button.setBackground(new RippleDrawable(android.content.res.ColorStateList.valueOf(0x44888888),fill,null));
        button.setAllCaps(false);button.setPadding(0,0,0,0);button.setElevation(0);
        button.setText(text);button.setTextSize(16);button.setTextColor(foreground);
        button.setGravity(Gravity.CENTER);button.setIncludeFontPadding(false);
        button.setOnClickListener(listener);
        return button;
    }
    @Override protected void onLayout(boolean changed,int left,int top,int right,int bottom){
        super.onLayout(changed,left,top,right,bottom);
        int w=getWidth(),h=getHeight();
        boolean compact=h<dp(452);
        int size=Math.min(Math.round(w*.76f),h-dp(compact?154:264));
        // On a short landscape display the side gutters give the camera
        // more usable pixels than a stacked title, square and action.
        int gutter=Math.max(title.getMeasuredWidth(),paste.getMeasuredWidth())+dp(22);
        int wideSize=Math.min(h-dp(36),w-2*gutter);
        if(compact&&wideSize>size&&h>=dp(176)){
            size=wideSize;
            int center=(w-Math.min(dp(354),size))/4;
            centerAt(title,center,h/2);
            centerAt(paste,w-center,h/2);
        }
        size=Math.max(0,Math.min(size,dp(354)));
        guide.box.set((w-size)/2f,(h-size)/2f,(w+size)/2f,(h+size)/2f);
        guide.invalidate();
        hint.setVisibility(compact?INVISIBLE:VISIBLE);
        hint.setTranslationY(guide.box.bottom+dp(10));
    }
    private static void centerAt(View v,int x,int y){
        int w=v.getMeasuredWidth(),h=v.getMeasuredHeight();
        v.layout(x-w/2,y-h/2,x-w/2+w,y-h/2+h);
    }

    // TextureView stretches the camera buffer by default. Use the same
    // centered scale for display and for the square decoded from NV21.
    int side;
    void transform(int w,int h,int bufferW,int bufferH,int rotation){
        boolean swap=rotation%180!=0;
        int width=swap?bufferH:bufferW,height=swap?bufferW:bufferH;
        float scale=Math.max((float)w/width,(float)h/height);
        Matrix m=new Matrix();
        m.setScale(width*scale/w,height*scale/h,w*.5f,h*.5f);
        preview.setTransform(m);
        side=Math.round(guide.box.width()/scale);
    }

    private final class Guide extends View {
        final RectF box=new RectF();
        final Path path=new Path();
        final Paint paint=new Paint(Paint.ANTI_ALIAS_FLAG);
        Guide(Context context){super(context);}
        @Override protected void onDraw(Canvas canvas){
            float r=Math.min(dp(26),box.width()/4);
            path.reset();path.setFillType(Path.FillType.EVEN_ODD);
            path.addRect(0,0,getWidth(),getHeight(),Path.Direction.CW);
            path.addRoundRect(box,r,r,Path.Direction.CW);
            paint.setStyle(Paint.Style.FILL);paint.setColor(0xaa060709);
            canvas.drawPath(path,paint);
            paint.setStyle(Paint.Style.STROKE);paint.setStrokeWidth(dp(1));paint.setColor(0x55ffffff);
            canvas.drawRoundRect(box,r,r,paint);
            paint.setColor(Color.WHITE);paint.setStrokeWidth(dp(4));paint.setStrokeCap(Paint.Cap.ROUND);
            float x=box.left,y=box.top;
            path.reset();path.moveTo(x,y+r*1.55f);
            path.lineTo(x,y+r);path.arcTo(x,y,x+2*r,y+2*r,180,90,false);path.lineTo(x+r*1.55f,y);
            canvas.save();
            for(int i=0;i<4;i++){
                canvas.drawPath(path,paint);
                canvas.rotate(90,box.centerX(),box.centerY());
            }
            canvas.restore();
        }
    }
}
