package app.agentbridge;

import android.content.Context;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.Looper;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.json.JSONObject;

/** A single background worker owns capture and the local Mandarin decoder. No audio files. */
final class OfflineSpeech {
    private static final ExecutorService worker=Executors.newSingleThreadExecutor();
    private static final int RATE=16000;
    private static final String MODEL="vosk-model-small-cn-0.22";
    private static native long open(String directory);
    private static native String decode(long decoder,short[] pcm,int count);
    private static native void close(long decoder);
    private final Handler main=new Handler(Looper.getMainLooper());
    private volatile boolean stopped,cancelled;
    interface Listener {
        void preview(String text);
        void complete(boolean ok,String value);
    }

    void start(Context context,Listener listener){
        Context app=context.getApplicationContext();
        worker.execute(()->record(app,listener));
    }
    void finish(){stopped=true;}
    void cancel(){cancelled=true;stopped=true;}

    // Only the pinned asset in the signed APK is used. Publish after full extraction.
    private static String prepare(Context context)throws IOException{
        File home=context.getNoBackupFilesDir();
        File ready=new File(home,MODEL);
        if(ready.isDirectory())return ready.getAbsolutePath();
        File temp=new File(home,MODEL+".part");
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
        return ready.getAbsolutePath();
    }

    private void record(Context app,Listener listener){
        AudioRecord mic=null;
        long decoder=0;
        String error="SPEECH_MODEL";
        StringBuilder words=new StringBuilder();
        try{
            if(cancelled)return;
            System.loadLibrary("bridge_dictation");
            decoder=open(prepare(app));
            if(decoder==0)throw new IOException();
            if(cancelled)return;
            error="SPEECH_AUDIO";
            int format=AudioFormat.ENCODING_PCM_16BIT,channel=AudioFormat.CHANNEL_IN_MONO;
            int min=AudioRecord.getMinBufferSize(RATE,channel,format);
            if(min<=0)throw new IOException();
            mic=new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,RATE,channel,format,Math.max(min,32000));
            mic.startRecording();
            if(mic.getRecordingState()!=AudioRecord.RECORDSTATE_RECORDING)throw new IOException();
            main.post(()->{if(!cancelled)listener.preview("");});
            short[] frame=new short[3200];
            for(int samples=0;!stopped&&samples<RATE*75;){
                int n=mic.read(frame,0,frame.length);
                if(n<=0)throw new IOException();
                samples+=n;
                String result=decode(decoder,frame,n);
                if(result==null)throw new IOException();
                JSONObject item=new JSONObject(result);
                if(item.has("text"))words.append(item.optString("text").replace(" ",""));
                String preview=words.toString()+item.optString("partial").replace(" ","");
                main.post(()->{if(!cancelled)listener.preview(preview);});
            }
            mic.stop();
            if(cancelled)return;
            error="SPEECH_MODEL";
            String tail=decode(decoder,null,0);
            if(tail==null)throw new IOException();
            String text=words.append(new JSONObject(tail).optString("text").replace(" ","")).toString().trim();
            main.post(()->{if(!cancelled)listener.complete(!text.isEmpty(),text.isEmpty()?"NO_SPEECH":text);});
        }catch(Exception|LinkageError e){
            String reason=e instanceof SecurityException?"SPEECH_PERMISSION":error;
            main.post(()->{if(!cancelled)listener.complete(false,reason);});
        }finally{
            if(mic!=null)mic.release();
            if(decoder!=0)close(decoder);
        }
    }
}
