package app.agentbridge;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.net.Uri;
import android.provider.Settings;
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

    private boolean permitted(){
        return owner.checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED;
    }
    // This is local-only. Neither the intent action nor its destination comes from the web page.
    private void settings(int id,boolean app){
        Intent intent=app?new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package",owner.getPackageName(),null)):new Intent(Settings.ACTION_VOICE_INPUT_SETTINGS);
        try{owner.startActivity(intent);owner.result(id,true,true);}
        catch(RuntimeException unavailable){owner.result(id,false,"NO_HANDLER");}
    }
    void perform(int id,JSONObject request){
        String action=request.optString("action");
        if(action.equals("microphoneSettings")||action.equals("recognitionSettings")){
            settings(id,action.equals("microphoneSettings"));return;
        }
        String token=request.optString("token");
        if(!token.matches("[0-9a-f]{32}")){owner.result(id,false,"BAD_INPUT");return;}
        if(request.optString("action").equals("dictate")){
            if(active!=null||requesting){owner.result(id,false,"BUSY");return;}
            boolean system=request.optBoolean("system");
            boolean local=!system&&(request.optBoolean("offline")||"zh".equals(Locale.getDefault().getLanguage()));
            boolean onDevice=false;
            if(!local&&!system&&Build.VERSION.SDK_INT>=31){
                try{onDevice=SpeechRecognizer.isOnDeviceRecognitionAvailable(owner);}
                catch(RuntimeException ignored){/* Try a regular recognition service. */}
            }
            active=new Session(id,token,system,onDevice);
            try{
                boolean available=onDevice;
                if(!local&&!available){
                    try{available=SpeechRecognizer.isRecognitionAvailable(owner);}
                    catch(RuntimeException unavailable){if(system)throw unavailable;}
                }
                if(local||(!system&&!available)){
                    active.offline=new OfflineSpeech();
                }else if(!available){active.done(false,"SPEECH_UNAVAILABLE");return;}
                if(!permitted()){
                    requesting=true;
                    owner.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO},PERMISSION);
                }else active.start();
            }catch(RuntimeException e){
                requesting=false;
                if(active!=null)active.done(false,permitted()?"SPEECH_FAILURE":"SPEECH_PERMISSION");
            }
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
        if(granted&&permitted())active.start();else active.done(false,"SPEECH_PERMISSION");
    }
    void cancel(){if(active!=null)active.done(false,"CANCELLED");}
    private final class Session implements RecognitionListener{
        final int id;
        final String token;
        SpeechRecognizer recognizer;
        OfflineSpeech offline;
        final boolean system,onDevice;
        boolean finishing,ready;
        final Runnable timeout=()->done(false,ready?"NO_SPEECH":"SPEECH_FAILURE");
        Session(int id,String token,boolean system,boolean onDevice){
            this.id=id;this.token=token;this.system=system;this.onDevice=onDevice;
        }
        void listening(){
            if(active!=this||ready||finishing)return;
            ready=true;
            timer.removeCallbacks(timeout);timer.postDelayed(timeout,85000);
            owner.preview(token,"");
        }
        String permissionError(){return permitted()?"SPEECH_SERVICE_PERMISSION":"SPEECH_PERMISSION";}
        void start(){
            try{
                if(offline!=null){
                    timer.postDelayed(timeout,30000);
                    offline.start(owner,new OfflineSpeech.Listener(){
                        public void preview(String text){
                            if(active!=Session.this||finishing)return;
                            if(!ready)listening();else owner.preview(token,text);
                        }
                        public void level(int percent){
                            if(active==Session.this&&!finishing)owner.level(token,percent);
                        }
                        public void complete(boolean ok,String value){done(ok,value);}
                    });
                    return;
                }
                recognizer=onDevice&&Build.VERSION.SDK_INT>=31
                    ?SpeechRecognizer.createOnDeviceSpeechRecognizer(owner):SpeechRecognizer.createSpeechRecognizer(owner);
                recognizer.setRecognitionListener(this);
                Intent listen=new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE,Locale.getDefault().toLanguageTag())
                    .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS,true)
                    .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE,!system);
                timer.postDelayed(timeout,12000);
                recognizer.startListening(listen);
            }catch(SecurityException denied){done(false,permissionError());}
            catch(RuntimeException error){done(false,"SPEECH_FAILURE");}
        }
        void finish(){
            if(finishing||(recognizer==null&&offline==null))return;
            finishing=true;
            timer.removeCallbacks(timeout);timer.postDelayed(timeout,offline!=null?30000:10000);
            if(offline!=null){offline.finish();return;}
            try{recognizer.stopListening();}catch(RuntimeException e){done(false,"SPEECH_FAILURE");}
        }
        void done(boolean ok,String value){
            if(active!=this)return;
            active=null;timer.removeCallbacks(timeout);
            if(offline!=null)offline.cancel();
            if(recognizer!=null){
                try{if(!ok)recognizer.cancel();}catch(RuntimeException ignored){}
                try{recognizer.destroy();}catch(RuntimeException ignored){}
            }
            owner.result(id,ok,value);
        }
        String first(Bundle b){
            ArrayList<String> items=b==null?null:b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            return items==null||items.isEmpty()||items.get(0)==null?"":items.get(0).trim();
        }
        @Override public void onReadyForSpeech(Bundle b){listening();}
        @Override public void onPartialResults(Bundle b){listening();if(active==this&&!finishing)owner.preview(token,first(b));}
        @Override public void onResults(Bundle b){
            String text=first(b);done(!text.isEmpty(),text.isEmpty()?"NO_SPEECH":text);
        }
        @Override public void onError(int code){
            switch(code){
                case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:done(false,permissionError());break;
                case SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE:
                case SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED:done(false,"SPEECH_LANGUAGE");break;
                case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:done(false,"SPEECH_BUSY");break;
                case SpeechRecognizer.ERROR_AUDIO:done(false,"SPEECH_AUDIO");break;
                case SpeechRecognizer.ERROR_NETWORK:
                case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:done(false,"SPEECH_NETWORK");break;
                case SpeechRecognizer.ERROR_NO_MATCH:
                case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:done(false,"NO_SPEECH");break;
                default:done(false,"SPEECH_FAILURE");
            }
        }
        @Override public void onBeginningOfSpeech(){listening();}
        @Override public void onRmsChanged(float rms){
            if(active==this&&ready&&!finishing)owner.level(token,Math.round(Math.max(0,Math.min(100,rms*9))));
        }
        @Override public void onBufferReceived(byte[] data){}
        @Override public void onEndOfSpeech(){}
        @Override public void onEvent(int event,Bundle data){}
    }
}
