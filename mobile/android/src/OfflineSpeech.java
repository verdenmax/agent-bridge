package app.agentbridge;

import android.content.Context;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.Looper;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.json.JSONObject;

/** Audio capture never waits for model extraction, initialization or decoding. */
final class OfflineSpeech {
    private static final ExecutorService capture=Executors.newSingleThreadExecutor();
    private static final ScheduledExecutorService recognition=Executors.newSingleThreadScheduledExecutor();
    private static final int RATE=16000, FRAME=RATE*80/1000, LIMIT=RATE*75;
    private static final short[] END=new short[0];
    // One bounded FIFO per recording, including room for the end marker.
    private final ArrayBlockingQueue<short[]> frames=new ArrayBlockingQueue<>((LIMIT+FRAME-1)/FRAME+1);
    private static final String MODEL="vosk-model-small-cn-0.22";
    private static native long loadModel(String directory);
    private static native void freeModel(long model);
    private static native long open(long model);
    private static native String decode(long decoder,short[] pcm,int count);
    private static native void close(long decoder);
    private final Handler main=new Handler(Looper.getMainLooper());
    private volatile boolean stopped,cancelled;
    interface Listener {
        void preview(String text);
        void level(int percent);
        void complete(boolean ok,String value);
    }

    void start(Context context,Listener listener){
        Context app=context.getApplicationContext();
        capture.execute(()->record(app,listener));
    }
    // A blocked read cannot observe stopped until the recorder is stopped
    // from another thread. Release remains on the capture thread.
    private volatile AudioRecord input;
    private final Runnable unblock=()->{
        if(input!=null)CompletableFuture.runAsync(this::stopRecording);
    };
    private synchronized void stopRecording(){
        if(input==null)return;
        try{input.stop();}catch(RuntimeException ignored){}
        input=null;
    }
    void finish(){
        stopped=true;
        // Let a normal read finish its last frame before interrupting it.
        main.postDelayed(unblock,3*FRAME*1000/RATE);
    }
    void cancel(){
        cancelled=true;stopped=true;
        main.removeCallbacks(unblock);unblock.run();
        frames.clear();frames.offer(END);
    }

    // Access only on the recognition executor. No decoder or audio crosses sessions.
    private static long model;
    private static ScheduledFuture<?> expiry;
    private static void release(){
        if(model!=0){freeModel(model);model=0;}
    }
    static void background(){recognition.execute(OfflineSpeech::release);}

    // Only the pinned asset in the signed APK is used. Publish after full extraction.
    private static long prepare(Context context)throws IOException{
        File home=context.getNoBackupFilesDir();
        File ready=new File(home,MODEL);
        File temp=new File(home,MODEL+".part");
        if(ready.isDirectory()){
            if(new File(ready,"am/final.mdl").length()>0){
                long cached=loadModel(ready.getAbsolutePath());
                if(cached!=0)return cached;
            }
            // A damaged cache must not make every later recording fail. Reuse
            // its space and republish only after restoring the signed asset.
            if(!ready.renameTo(temp))throw new IOException();
        }
        try(ZipInputStream zip=new ZipInputStream(context.getAssets().open("mandarin.zip"))){
            ZipEntry e;
            while((e=zip.getNextEntry())!=null){
                if(e.isDirectory())continue;
                String name=e.getName();
                if(!name.startsWith(MODEL+"/"))throw new IOException();
                File out=new File(temp,name.substring(MODEL.length()+1));
                if(!out.getCanonicalPath().startsWith(temp.getCanonicalPath()+File.separator))throw new IOException();
                Files.createDirectories(out.getParentFile().toPath());
                Files.copy(zip,out.toPath(),java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            }
        }
        if(!new File(temp,"am/final.mdl").isFile()||!temp.renameTo(ready))throw new IOException();
        return loadModel(ready.getAbsolutePath());
    }

    private void record(Context app,Listener listener){
        AudioRecord mic=null;
        try{
            if(stopped)return;
            int format=AudioFormat.ENCODING_PCM_16BIT,channel=AudioFormat.CHANNEL_IN_MONO;
            int min=AudioRecord.getMinBufferSize(RATE,channel,format);
            if(min<=0)throw new IOException();
            mic=new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,RATE,channel,format,Math.max(min,32000));
            if(stopped)return;
            mic.startRecording();
            if(mic.getRecordingState()!=AudioRecord.RECORDSTATE_RECORDING)throw new IOException();
            input=mic;
            main.post(()->{if(!cancelled)listener.preview("");});
            recognition.execute(()->recognize(app,listener));
            for(int samples=0;!stopped&&samples<LIMIT;){
                short[] frame=new short[Math.min(FRAME,LIMIT-samples)];
                int n=mic.read(frame,0,frame.length,AudioRecord.READ_BLOCKING);
                if(cancelled||(stopped&&n<=0))break;
                if(n<=0)throw new IOException();
                if(n!=frame.length)frame=Arrays.copyOf(frame,n);
                // Reserve the final queue slot for END even on short device reads.
                if(frames.remainingCapacity()<=1||!frames.offer(frame))throw new IOException();
                samples+=n;
                int peak=0;
                for(short sample:frame)peak=Math.max(peak,Math.abs((int)sample));
                int level=(int)Math.min(100,Math.sqrt(peak/12000.0)*100);
                main.post(()->{if(!cancelled)listener.level(level);});
            }
        }catch(RuntimeException|IOException e){
            String reason=e instanceof SecurityException?"SPEECH_PERMISSION":"SPEECH_AUDIO";
            main.post(()->{if(!cancelled)listener.complete(false,reason);});
        }finally{
            stopRecording();
            frames.offer(END);
            if(mic!=null)mic.release();
        }
    }

    private void recognize(Context app,Listener listener){
        if(cancelled)return;
        if(expiry!=null)expiry.cancel(false);
        long decoder=0;
        try{
            if(model==0){
                System.loadLibrary("bridge_dictation");
                model=prepare(app);
            }
            if(cancelled)return;
            decoder=open(model);
            if(decoder==0)throw new IOException();
            StringBuilder words=new StringBuilder();
            String previous="";
            while(!cancelled){
                short[] frame=frames.take();
                if(frame==END)break;
                String result=decode(decoder,frame,frame.length);
                if(result==null)throw new IOException();
                JSONObject item=new JSONObject(result);
                if(item.has("text"))words.append(item.optString("text").replace(" ",""));
                String preview=words.toString()+item.optString("partial").replace(" ","");
                if(!preview.equals(previous)){
                    main.post(()->{if(!cancelled)listener.preview(preview);});
                    previous=preview;
                }
            }
            if(cancelled)return;
            String tail=decode(decoder,null,0);
            if(tail==null)throw new IOException();
            String text=words.append(new JSONObject(tail).optString("text").replace(" ","")).toString().trim();
            main.post(()->{if(!cancelled)listener.complete(!text.isEmpty(),text.isEmpty()?"NO_SPEECH":text);});
        }catch(Exception|LinkageError e){
            stopped=true;
            main.post(()->{if(!cancelled)listener.complete(false,"SPEECH_MODEL");});
        }finally{
            if(decoder!=0)close(decoder);
            expiry=recognition.schedule(OfflineSpeech::release,2,TimeUnit.MINUTES);
        }
    }
}
