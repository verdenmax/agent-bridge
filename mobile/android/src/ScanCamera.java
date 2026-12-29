//! Guide: docs/components/clients.md
package app.agentbridge;

import android.graphics.ImageFormat;
import android.graphics.SurfaceTexture;
import android.hardware.Camera;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.view.TextureView;
import java.util.List;

/** One camera owner per scan. All driver calls, including release, use its looper. */
@SuppressWarnings("deprecation")
final class ScanCamera implements TextureView.SurfaceTextureListener {
    interface Result { void finish(boolean ok,String value); }
    private final ScanPanel panel;
    private final Result callback;
    private final HandlerThread worker=new HandlerThread("QR camera");
    private final Handler driver;
    private Camera camera; // driver only
    private volatile int epoch;
    private boolean resumed,compatible;
    private SurfaceTexture activeSurface;
    private int width,height,rotation,darkFrames;
    private final Progress progress=new Progress();
    private final Runnable timeout=this::checkProgress;

    // Either stream can freeze after a good first frame. One timer follows
    // the older of the two, without posting or cancelling work on every frame.
    static final class Progress {
        static final long LIMIT=5000;
        private long display,decode;
        private boolean visible;
        void reset(long now){display=decode=now;visible=false;}
        long remaining(long now){return LIMIT-(now-Math.min(display,decode));}
        void decoding(long now){
            if(remaining(now)>0)decode=now;
        }
        void displayed(long now){
            if(remaining(now)<=0)return;
            display=now;visible=true;
        }
        boolean received(long now){
            if(remaining(now)<=0)return false;
            decode=now;
            return visible;
        }
    }

    ScanCamera(ScanPanel panel,Result callback){
        this.panel=panel;this.callback=callback;
        worker.start();
        driver=new Handler(worker.getLooper());
        panel.preview.setSurfaceTextureListener(this);
    }

    void resume(){
        if(resumed)return;
        resumed=true;
        start(false);
    }
    void pause(){
        resumed=false;
        retire();
    }
    void close(){
        pause();
        panel.preview.setSurfaceTextureListener(null);
        worker.quitSafely();
    }
    private void retire(){
        epoch++;
        activeSurface=null;
        panel.removeCallbacks(timeout);
        driver.post(this::release);
    }
    private void watch(){
        progress.reset(SystemClock.uptimeMillis());
        panel.postDelayed(timeout,Progress.LIMIT);
    }
    private void checkProgress(){
        if(!resumed)return;
        long left=progress.remaining(SystemClock.uptimeMillis());
        if(left>0)panel.postDelayed(timeout,left);
        else retry("CAMERA_PREVIEW");
    }
    private void release(){
        Camera old=camera;camera=null;
        if(old==null)return;
        try{old.setOneShotPreviewCallback(null);old.stopPreview();}catch(RuntimeException ignored){}
        try{old.release();}catch(RuntimeException ignored){}
    }
    private void retry(String reason){
        if(!resumed)return;
        if(!compatible&&!"CAMERA_PERMISSION".equals(reason))start(true);
        else callback.finish(false,reason);
    }
    private void start(boolean fallback){
        retire();
        if(!resumed)return;
        compatible=fallback;darkFrames=0;
        watch();
        TextureView view=panel.preview;
        SurfaceTexture texture=view.getSurfaceTexture();
        if(texture==null||view.getDisplay()==null)return; // Surface callback will start it.
        int id=epoch,degrees=view.getDisplay().getRotation()*90;
        driver.post(()->open(texture,id,degrees,fallback));
    }
    private void error(int id,String reason){
        panel.post(()->{if(id==epoch)retry(reason);});
    }
    private void open(SurfaceTexture texture,int id,int degrees,boolean fallback){
        if(id!=epoch)return;
        try{
            int count=Camera.getNumberOfCameras();
            if(count==0){error(id,"CAMERA_UNAVAILABLE");return;}
            int selected=0;
            Camera.CameraInfo info=new Camera.CameraInfo();
            for(int i=0;i<count;i++){
                Camera.getCameraInfo(i,info);
                if(info.facing==Camera.CameraInfo.CAMERA_FACING_BACK){selected=i;break;}
            }
            Camera.getCameraInfo(selected,info);
            camera=Camera.open(selected);
            if(id!=epoch){release();return;}
            camera.setErrorCallback((e,c)->{if(c==camera)error(id,"CAMERA_UNAVAILABLE");});
            Camera.Parameters p=camera.getParameters();
            // Some drivers advertise sizes/focus combinations they reject when
            // starting. The second attempt retains the camera's own defaults.
            if(!fallback){
                int best=0;
                for(Camera.Size size:p.getSupportedPreviewSizes()){
                    int pixels=size.width*size.height;
                    // Preserve enough samples for dense codes inside the cropped guide.
                    if(pixels<=1920*1080&&pixels>best){
                        p.setPreviewSize(size.width,size.height);
                        best=pixels;
                    }
                }
                List<String> modes=p.getSupportedFocusModes();
                if(modes!=null&&modes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE))
                    p.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
                else if(modes!=null&&modes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO))
                    p.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO);
            }
            if(!fallback||p.getPreviewFormat()!=ImageFormat.NV21){
                p.setPreviewFormat(ImageFormat.NV21);
                camera.setParameters(p);
            }
            int angle=info.facing==Camera.CameraInfo.CAMERA_FACING_FRONT?
                (360-(info.orientation+degrees)%360)%360:(info.orientation+360-degrees)%360;
            camera.setDisplayOrientation(angle);
            Camera.Size size=camera.getParameters().getPreviewSize();
            texture.setDefaultBufferSize(size.width,size.height);
            camera.setPreviewTexture(texture);
            camera.startPreview();
            panel.post(()->{
                if(id!=epoch)return;
                // Driver setup and the first QR decode each need a bounded
                // startup budget. The existing timer follows both streams.
                progress.reset(SystemClock.uptimeMillis());
                activeSurface=texture;
                width=size.width;height=size.height;rotation=angle;
                position();
                frame(id,true);
            });
        }catch(SecurityException e){release();error(id,"CAMERA_PERMISSION");}
        catch(Exception e){release();error(id,"CAMERA_UNAVAILABLE");}
    }
    private void position(){
        TextureView v=panel.preview;
        if(width>0&&v.getWidth()>0&&v.getHeight()>0)
            panel.transform(v.getWidth(),v.getHeight(),width,height,rotation);
    }
    // One outstanding callback. Let the driver size the NV21 buffer, including
    // any device-specific padding, instead of handing it a tightly packed array.
    private void frame(int id,boolean first){
        int side=panel.side,w=width,h=height;
        driver.post(()->{
            if(id!=epoch||camera==null)return;
            try{
                camera.setOneShotPreviewCallback((bytes,source)->{
                    if(id!=epoch||source!=camera)return;
                    if(bytes==null||bytes.length<w*h){error(id,"CAMERA_PREVIEW");return;}
                    if(first)panel.post(()->{if(id==epoch)progress.decoding(SystemClock.uptimeMillis());});
                    boolean dark=QrFrame.dark(bytes,w*h);
                    String text=dark?null:QrFrame.read(bytes,w,h,side);
                    panel.post(()->{
                        if(id!=epoch)return;
                        darkFrames=dark?darkFrames+1:0;
                        panel.lighting(darkFrames>=12);
                        boolean visible=progress.received(SystemClock.uptimeMillis());
                        if(visible&&text!=null&&side==panel.side)callback.finish(true,text);
                        else frame(id,false);
                    });
                });
            }catch(RuntimeException e){error(id,"CAMERA_PREVIEW");}
        });
    }
    @Override public void onSurfaceTextureAvailable(SurfaceTexture s,int w,int h){if(resumed)start(false);}
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture s){
        retire();
        if(resumed)watch();
        return true;
    }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture s,int w,int h){
        if(resumed)start(false);
    }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture s){
        if(s==activeSurface)progress.displayed(SystemClock.uptimeMillis());
    }
}
