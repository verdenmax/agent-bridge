package app.agentbridge;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import java.util.ArrayList;
import java.util.Locale;
import org.json.JSONObject;

/** Main-thread only. One recording is owned by one draft token, including permission prompts. */
final class Dictation {
    static final int PERMISSION=10;
    private final MainActivity owner;
    private final Handler timer=new Handler(Looper.getMainLooper());
    private Session active;
    private boolean requesting;
    Dictation(MainActivity owner){this.owner=owner;}

    void perform(int id,JSONObject request){
        String token=request.optString("token");
        if(!token.matches("[0-9a-f]{32}")){owner.result(id,false,"BAD_INPUT");return;}
        if(request.optString("action").equals("dictate")){
            if(active!=null||requesting){owner.result(id,false,"BUSY");return;}
            active=new Session(id,token);
            if(!SpeechRecognizer.isRecognitionAvailable(owner)){
                active.done(false,"SPEECH_UNAVAILABLE");return;
            }
            if(owner.checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED){
                requesting=true;
                owner.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO},PERMISSION);
            }else active.start();
            return;
        }
        if(active!=null&&token.equals(active.token)){
            if(request.optString("action").equals("cancelVoice"))cancel();
            else active.finish();
        }
        owner.result(id,true,true);
    }
    void permission(boolean granted){
        requesting=false;
        if(active==null)return;
        if(granted)active.start();else active.done(false,"SPEECH_PERMISSION");
    }
    void cancel(){if(active!=null)active.done(false,"CANCELLED");}
    private final class Session implements RecognitionListener{
        final int id;
        final String token;
        SpeechRecognizer recognizer;
        boolean finishing;
        final Runnable timeout=()->done(false,"NO_SPEECH");
        Session(int id,String token){this.id=id;this.token=token;}
        void start(){
            try{
                recognizer=SpeechRecognizer.createSpeechRecognizer(owner);
                recognizer.setRecognitionListener(this);
                Intent listen=new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE,Locale.getDefault().toLanguageTag())
                    .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS,true)
                    .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE,true);
                timer.postDelayed(timeout,85000);
                recognizer.startListening(listen);
            }catch(RuntimeException error){done(false,"SPEECH_UNAVAILABLE");}
        }
        void finish(){
            if(finishing||recognizer==null)return;
            finishing=true;
            timer.removeCallbacks(timeout);timer.postDelayed(timeout,10000);
            try{recognizer.stopListening();}catch(RuntimeException e){done(false,"SPEECH_FAILURE");}
        }
        void done(boolean ok,String value){
            if(active!=this)return;
            active=null;timer.removeCallbacks(timeout);
            if(recognizer!=null){
                try{if(!ok)recognizer.cancel();}finally{recognizer.destroy();}
            }
            owner.result(id,ok,value);
        }
        String first(Bundle b){
            ArrayList<String> items=b==null?null:b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            return items==null||items.isEmpty()||items.get(0)==null?"":items.get(0).trim();
        }
        @Override public void onReadyForSpeech(Bundle b){if(active==this)owner.preview(token,"");}
        @Override public void onPartialResults(Bundle b){if(active==this&&!finishing)owner.preview(token,first(b));}
        @Override public void onResults(Bundle b){
            String text=first(b);done(!text.isEmpty(),text.isEmpty()?"NO_SPEECH":text);
        }
        @Override public void onError(int code){
            switch(code){
                case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:done(false,"SPEECH_PERMISSION");break;
                case SpeechRecognizer.ERROR_NO_MATCH:
                case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:done(false,"NO_SPEECH");break;
                default:done(false,"SPEECH_FAILURE");
            }
        }
        @Override public void onBeginningOfSpeech(){}
        @Override public void onRmsChanged(float rms){}
        @Override public void onBufferReceived(byte[] data){}
        @Override public void onEndOfSpeech(){}
        @Override public void onEvent(int event,Bundle data){}
    }
}
