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
        title.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        if(android.os.Build.VERSION.SDK_INT>=28)title.setAccessibilityHeading(true);
        title.setMinHeight(dp(48));
        LayoutParams heading=position(-2,-2,Gravity.CENTER_HORIZONTAL|Gravity.TOP,8);
        heading.leftMargin=heading.rightMargin=dp(64);
        addView(title,heading);
        Button cancel=action("×",0x55000000,Color.WHITE,close);
        // This is an icon, with a separate TalkBack label.
        cancel.setTextSize(android.util.TypedValue.COMPLEX_UNIT_DIP,30);
        cancel.setContentDescription("取消扫码");
        LayoutParams left=position(48,48,Gravity.START|Gravity.TOP,8);
        left.setMarginStart(dp(12));
        addView(cancel,left);
        hint=label("将电脑上的配对二维码放入框内",15);
        hint.setPadding(dp(16),0,dp(16),0);
        addView(hint,position(-1,-2,Gravity.CENTER_HORIZONTAL|Gravity.TOP,0));
        paste=action("粘贴配对信息",0xfff6f6f6,0xff191919,manual);
        paste.setMinHeight(dp(52));
        paste.setSingleLine(false);
        paste.setEllipsize(null);
        paste.setPadding(dp(22),dp(6),dp(22),dp(6));
        LayoutParams action=position(-2,-2,Gravity.CENTER_HORIZONTAL|Gravity.BOTTOM,20);
        action.leftMargin=action.rightMargin=dp(12);
        addView(paste,action);
    }

    private boolean dim;
    void lighting(boolean dark){
        if(dim==dark)return;
        dim=dark;
        // The title stays visible even when the secondary hint cannot fit.
        title.setTextSize(dark?15:18);
        title.setText(dark?"检查相机开关":"扫码配对");
        title.setContentDescription(dark?"画面过暗，请检查系统相机开关或镜头遮挡":null);
        hint.setText(dark?"画面过暗，请检查镜头是否被遮挡":"将电脑上的配对二维码放入框内");
    }

    private int dp(float n){return Math.round(n*density);}
    private LayoutParams position(int w,int h,int gravity,int margin){
        LayoutParams p=new LayoutParams(w<0?w:dp(w),h<0?h:dp(h),gravity);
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
        // Keep the decode square centred. Reserve space from the measured
        // lines, including Android's nonlinear font scaling, on both sides.
        int edge=Math.max(title.getBottom()+dp(8),h-paste.getTop()+dp(6));
        int withHint=Math.max(edge,h-paste.getTop()+hint.getMeasuredHeight()+dp(18));
        boolean compact=h<dp(452)||h-2*withHint<dp(160);
        int size=Math.min(Math.round(w*.76f),h-2*(compact?edge:withHint));
        // On a short landscape display the side gutters give the camera
        // more usable pixels than a stacked title, square and action.
        int gutter=Math.max(title.getMeasuredWidth(),paste.getMeasuredWidth())+dp(22);
        int wideSize=Math.min(h-dp(36),w-2*gutter);
        if(compact&&wideSize>size&&h>=dp(128)+title.getMeasuredHeight()){
            size=wideSize;
            int center=(w-Math.min(dp(354),size))/4;
            centerAt(title,center,h/2);
            centerAt(paste,w-center,h/2);
        }
        size=Math.max(0,Math.min(size,dp(354)));
        guide.box.set((w-size)/2f,(h-size)/2f,(w+size)/2f,(h+size)/2f);
        guide.invalidate();
        hint.setVisibility(compact?INVISIBLE:VISIBLE);
        hint.offsetTopAndBottom(Math.round(guide.box.bottom)+dp(10)-hint.getTop());
        updateCrop();
    }
    private static void centerAt(View v,int x,int y){
        int w=v.getMeasuredWidth(),h=v.getMeasuredHeight();
        v.layout(x-w/2,y-h/2,x-w/2+w,y-h/2+h);
    }

    // TextureView stretches the camera buffer by default. Use the same
    // centered scale for display and for the square decoded from NV21.
    int side;
    private float scale;
    private void updateCrop(){
        if(scale>0)side=Math.round(guide.box.width()/scale);
    }
    void transform(int w,int h,int bufferW,int bufferH,int rotation){
        boolean swap=rotation%180!=0;
        int width=swap?bufferH:bufferW,height=swap?bufferW:bufferH;
        scale=Math.max((float)w/width,(float)h/height);
        Matrix m=new Matrix();
        m.setScale(width*scale/w,height*scale/h,w*.5f,h*.5f);
        preview.setTransform(m);
        updateCrop();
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
