//! Guide: docs/components/clients.md
package app.agentbridge;

import android.content.*;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import java.io.File;
import java.io.IOException;
import java.util.Locale;
import java.util.concurrent.Executor;
import org.json.JSONObject;

/** Only message text crosses the local bridge. Never accept an intent, path or destination. */
final class MessageActions {
    private final MainActivity owner;
    private final Executor worker;
    private final Handler main=new Handler(Looper.getMainLooper());
    private TextToSpeech reader;
    private String speaking;
    private volatile int sharing;
    MessageActions(MainActivity owner,Executor worker){this.owner=owner;this.worker=worker;}

    void perform(int id,JSONObject args){
        String op=args.optString("action"),token=args.optString("token");
        if(op.equals("stopReading")){
            if(token.equals(speaking))stop();
            owner.result(id,true,true);return;
        }
        if(op.equals("cancelShare")){
            Object request=args.opt("request");
            if(!(request instanceof Integer)||(Integer)request<=0){owner.result(id,false,"BAD_INPUT");return;}
            cancelShare((Integer)request);
            owner.result(id,true,true);return;
        }
        String text=args.optString("text");
        if(text.isEmpty()){owner.result(id,false,"BAD_INPUT");return;}
        if(op.equals("shareMessage")){
            String format=args.optString("format");
            if(!format.equals("text")&&!format.equals("image")&&!format.equals("pdf")){
                owner.result(id,false,"BAD_INPUT");return;
            }
            if(sharing!=0){owner.result(id,false,"BUSY");return;}
            sharing=id;
            worker.execute(()->share(id,format,text));
        }else if(token.matches("[a-f0-9]{32}")){
            stop();speaking=token;
            try{
                reader=new TextToSpeech(owner.getApplicationContext(),status->main.post(()->{
                    if(!token.equals(speaking))return;
                    try{
                        if(status!=TextToSpeech.SUCCESS)throw new IllegalStateException();
                        read(token,text);
                    }catch(RuntimeException e){ended(token,true);}
                }));
                owner.result(id,true,true);
            }catch(RuntimeException e){stop();owner.result(id,false,"NO_READER");}
        }else owner.result(id,false,"BAD_INPUT");
    }
    private void share(int id,String format,String text){
        if(sharing!=id)return;
        boolean pdf=format.equals("pdf");
        final File file;
        try{
            file=format.equals("text")?null:MessageProvider.render(owner.getApplicationContext(),text,pdf);
        }catch(IllegalArgumentException e){
            failedShare(id,"IMAGE_TOO_LONG".equals(e.getMessage())?"IMAGE_TOO_LONG":"DOCUMENT_TOO_LONG");return;
        }catch(IOException|RuntimeException|OutOfMemoryError e){
            failedShare(id,"SHARE_FAILED");return;
        }
        main.post(()->{
            // Only a file actually handed to the system needs to stay readable.
            boolean handed=finishShare(id,file,text,pdf);
            if(!handed&&file!=null)file.delete();
        });
    }
    private void failedShare(int id,String error){
        main.post(()->{
            if(sharing==id){sharing=0;owner.result(id,false,error);}
        });
    }
    private boolean finishShare(int id,File file,String text,boolean pdf){
        if(sharing!=id)return false;
        sharing=0;
        if(!owner.hasWindowFocus()||owner.isFinishing()||owner.isDestroyed()){
            owner.result(id,false,"CANCELLED");return false;
        }
        try{
            Intent intent=new Intent(Intent.ACTION_SEND);
            if(file==null)intent.setType("text/plain").putExtra(Intent.EXTRA_TEXT,text);
            else{
                Uri uri=MessageProvider.publish(owner.getApplicationContext(),file);
                intent.setType(pdf?"application/pdf":"image/png").putExtra(Intent.EXTRA_STREAM,uri);
                intent.setClipData(ClipData.newRawUri("Message",uri));
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            }
            owner.startActivity(Intent.createChooser(intent,null));
        }catch(RuntimeException|OutOfMemoryError e){owner.result(id,false,"SHARE_FAILED");return false;}
        owner.result(id,true,true);
        return true;
    }
    private void read(String token,String text){
        Locale locale=text.codePoints().anyMatch(c->Character.UnicodeScript.of(c)==Character.UnicodeScript.HAN)
            ?Locale.SIMPLIFIED_CHINESE:Locale.getDefault();
        if(reader.setLanguage(locale)<0)throw new IllegalStateException();
        reader.setOnUtteranceProgressListener(new UtteranceProgressListener(){
            @Override public void onStart(String id){}
            @Override public void onDone(String id){if(token.equals(id))main.post(()->ended(token,false));}
            @Override public void onError(String id){main.post(()->ended(token,true));}
            @Override public void onStop(String id,boolean interrupted){main.post(()->ended(token,false));}
        });
        int limit=TextToSpeech.getMaxSpeechInputLength()-1;
        for(int from=0;from<text.length();){
            int end=Math.min(text.length(),from+limit);
            if(end<text.length()&&Character.isHighSurrogate(text.charAt(end-1)))end--;
            String id=end==text.length()?token:token+"-"+end;
            if(reader.speak(text.substring(from,end),TextToSpeech.QUEUE_ADD,null,id)!=TextToSpeech.SUCCESS)
                throw new IllegalStateException();
            from=end;
        }
    }
    private void ended(String token,boolean failed){
        if(!token.equals(speaking))return;
        stop();owner.readEnded(token,failed);
    }
    private void stop(){
        speaking=null;
        if(reader!=null){
            try{reader.stop();}catch(RuntimeException ignored){}
            try{reader.shutdown();}catch(RuntimeException ignored){}
            reader=null;
        }
    }
    // Once finishShare hands off to the system, it no longer owns this slot.
    private void cancelShare(int request){
        if(request==0||sharing!=request)return;
        sharing=0;
        owner.result(request,false,"CANCELLED");
    }
    void background(){stop();cancelShare(sharing);}
}
