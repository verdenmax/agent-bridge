package app.ownercheck;
import android.app.*;
import android.content.*;
import android.os.*;
import android.view.*;
import android.webkit.WebView;
import java.util.concurrent.*;
import java.net.*;
import java.io.*;
import org.json.JSONObject;

public final class Probe extends Instrumentation {
    WebView web;
    PrintWriter note;
    @Override public void onCreate(Bundle args){ super.onCreate(args); start(); }
    String js(String code)throws Exception{
        ArrayBlockingQueue<String> result=new ArrayBlockingQueue<>(1);
        runOnMainSync(()->web.evaluateJavascript(code,v->result.offer(v==null?"null":v)));
        String value=result.poll(40,TimeUnit.SECONDS);
        if(value==null)throw new AssertionError("WebView timeout");
        return value;
    }
    void until(String test,int sec)throws Exception{
        long end=System.currentTimeMillis()+sec*1000L;
        do {
            if(js("Boolean("+test+")").equals("true"))return;
            Thread.sleep(800);
        }while(System.currentTimeMillis()<end);
        throw new AssertionError("condition timeout " + test);
    }
    String request(String k, BufferedReader read)throws Exception{
        note.println(k);
        String answer=read.readLine();
        if(answer==null)throw new AssertionError("host ended");
        return answer;
    }
    // Deterministic on headless AVDs with hardware keyboards. Exercise real
    // WindowInsets dispatch and WebView measurement without installing an IME.
    private void keyboard(Activity app)throws Exception{
        if(Build.VERSION.SDK_INT<30)return;
        View root=app.findViewById(android.R.id.content);
        int height=Integer.parseInt(js("innerHeight"));
        runOnMainSync(()->{
            WindowInsets keyboard=new WindowInsets.Builder(root.getRootWindowInsets())
                .setInsets(WindowInsets.Type.ime(),android.graphics.Insets.of(0,0,0,root.getHeight()/3))
                .setVisible(WindowInsets.Type.ime(),true).build();
            root.dispatchApplyWindowInsets(keyboard);
        });
        until("innerHeight<"+height+"*0.9 && document.getElementById('send').getBoundingClientRect().bottom<=innerHeight+1",12);
        runOnMainSync(()->root.dispatchApplyWindowInsets(root.getRootWindowInsets()));
        until("Math.abs(innerHeight-"+height+")<=1",12);
    }
    // A loopback socket that never answers keeps one strict dial and its
    // followers busy. More calls than workers also exercise the Java queue.
    private void queuedReads()throws Exception{
        try(DatagramSocket sink=new DatagramSocket(0,InetAddress.getByName("127.0.0.1"))){
            sink.setSoTimeout(12000);
            js("native({action:'identity'}).then(id=>{"+
                "const target={v:2,relay:false,to:{id,addrs:[]},rendezvous:'127.0.0.1:"+sink.getLocalPort()+"'};"+
                "Promise.all(Array.from({length:11},()=>native({action:'rpc',target,body:{op:'list'}})"+
                ".then(()=>false,e=>e.message==='OFFLINE'))).then(flags=>window.queueCancelled=flags.every(Boolean));});");
            sink.receive(new DatagramPacket(new byte[64],64));
            js("native({action:'notifications'}).then(()=>native({action:'disconnect'}))"+
                ".then(()=>window.queueDisconnected=true);");
            until("window.queueCancelled&&window.queueDisconnected",12);
        }
    }
    @Override public void onStart(){
        Bundle result=new Bundle();
        try(Socket channel=new Socket("127.0.0.1",43017)){
            BufferedReader read=new BufferedReader(new InputStreamReader(channel.getInputStream(),"UTF-8"));
            note=new PrintWriter(new OutputStreamWriter(channel.getOutputStream(),"UTF-8"),true);
            note.println("start");
            Intent i=new Intent().setClassName("app.agentbridge","app.agentbridge.MainActivity").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            Activity app=startActivitySync(i);
            runOnMainSync(()->web=(WebView)((ViewGroup)app.findViewById(android.R.id.content)).getChildAt(0));
            until("window.BridgeNative && window.bridgeResult && !document.getElementById('welcome').hidden",180);
            if(Build.VERSION.SDK_INT>=30)runOnMainSync(()->{
                WindowInsets insets=web.getRootWindowInsets();
                int[] position=new int[2];
                web.getLocationInWindow(position);
                if(!insets.isVisible(WindowInsets.Type.statusBars())||
                   position[1]<insets.getInsets(WindowInsets.Type.statusBars()).top)
                    throw new AssertionError("status bar overlap");
            });
            // The test APK only drives the embedded UI. Production Iroh carries the conversation.
            js("native({action:'appInfo'}).then(info=>window.checkedVersion=info.version)");
            until("window.checkedVersion?.startsWith('v')",15);
            try (BufferedReader script = new BufferedReader(new InputStreamReader(
                    getContext().getAssets().open("menu_contract.js"),"UTF-8"))) {
                StringBuilder source=new StringBuilder();
                for(String line;(line=script.readLine())!=null;)source.append(line).append('\n');
                if(!"true".equals(js(source.toString())))throw new AssertionError("Session menu contract");
            }
            String engine=request("engine",read);
            boolean cx=engine.equals("codex");
            if(cx){
                queuedReads();
                // Empty emulator, no speech service required. Use the real microphone lifecycle,
                // decoder and JNI. Never infer transcription accuracy from a silent emulator.
                js("window.prevVoice=window.voicePreview;window.voicePreview=()=>{window.micReady=true};"+
                    "window.testToken='b'.repeat(32);native({action:'dictate',token:testToken,offline:true})"+
                    ".then(()=>window.voiceDone='unexpected').catch(e=>window.voiceDone=e.message)");
                until("window.micReady||window.voiceDone",35);
                until("window.micReady",2);
                js("native({action:'cancelVoice',token:testToken});window.voicePreview=window.prevVoice");
                until("window.voiceDone==='CANCELLED'",5);
            }
            String marker=cx?"FROMPHONE":"MOBILEONE";
            String reply=cx?"MOCKREPLY3":"MODELREPLY2";
            js("document.getElementById('paste').click()");
            until("document.querySelector('dialog[open] textarea')",15);
            String ticket=request("ticket",read);
            js("document.querySelector('dialog textarea').value="+JSONObject.quote(ticket)+"; document.querySelector('dialog button.primary').click()");
            until("!document.getElementById('digits').hidden",55);
            String code=js("document.getElementById('digits').textContent").replace("\"","");
            request("code "+code,read);
            until("document.getElementById('messages').innerText.includes('PCFIRST')",65);
            if(!js("!document.getElementById('messages').innerText.includes('PCAGAIN') && !document.getElementById('messages').innerText.includes('PCDRAFT')").equals("true"))throw new AssertionError("draft");
            if(cx){
                js("document.getElementById('switcher').click()");
                until("document.getElementById('disconnect').offsetHeight>0",10);
                js("document.getElementById('disconnect').click()");
                until("document.querySelector('dialog[open]')?.innerText.includes('开启后台审批提醒')",20);
                js("Array.from(document.querySelectorAll('#modal button')).find(b=>b.innerText==='开启后台审批提醒').click()");
                until("!document.querySelector('dialog[open]')",25);
                until("(native({action:'notifications'}).then(v=>window.listening=v),window.listening)",20);
                until("!document.getElementById('policy').disabled && !document.getElementById('policy').hidden",15);
                js("document.getElementById('policy').click();Array.from(document.querySelectorAll('#choicePanel button')).find(b=>b.innerText==='接收审批与提问').click();document.querySelector('dialog button.primary').click()");
                until("document.getElementById('live').textContent.includes('已订阅')",20);
                until("!document.getElementById('modelPicker').hidden && !document.getElementById('modelPicker').disabled",15);
                js("document.getElementById('modelPicker').click();document.querySelector('.pickerModel')?.click();Array.from(document.querySelectorAll('[data-model]')).find(b=>b.dataset.model==='gpt-5.5').click();document.getElementById('choicePanel').close()");
                until("document.getElementById('model').value==='gpt-5.5'",5);
            }
            if(cx)keyboard(app);
            note.println("received");
            js("document.getElementById('text').value='"+marker+"';document.getElementById('text').dispatchEvent(new Event('input',{bubbles:true}));");
            until("!document.getElementById('send').disabled",15);
            js("document.getElementById('send').click()");
            if(cx){
                NotificationManager manager=app.getSystemService(NotificationManager.class);
                long until=System.currentTimeMillis()+40000;
                boolean seen=false;
                while(!seen&&System.currentTimeMillis()<until){
                    for(android.service.notification.StatusBarNotification n:manager.getActiveNotifications()){
                        Notification value=n.getNotification();
                        if("decisions".equals(value.getChannelId())){
                            if(value.visibility!=Notification.VISIBILITY_SECRET||value.contentIntent==null||
                               String.valueOf(value.extras.get(Notification.EXTRA_TEXT)).contains("Pick a scope"))
                                throw new AssertionError("notification disclosure");
                            seen=true;
                        }
                    }
                    if(!seen)Thread.sleep(500);
                }
                if(!seen)throw new AssertionError("No approval alert");
                until("document.querySelector('#decisions .choice')?.textContent==='Project'",25);
                js("document.querySelector('#decisions .choice').click();document.querySelector('#decisions button.primary').click()");
            }
            until("document.getElementById('messages').innerText.includes('"+reply+"')",55);
            Thread.sleep(2800);
            request("sent",read);
            until("!document.getElementById('welcome').hidden && document.getElementById('welcomeError').textContent.includes('授权') && !document.getElementById('messages').innerText",40);
            if(cx)until("(native({action:'notifications'}).then(v=>window.listening=v),!window.listening)",35);
            note.println("revoked");
            result.putString("summary","PASS WebView pairing, two-way messages, revocation");
            finish(Activity.RESULT_OK,result);
        }catch(Throwable e){
            result.putString("issue",e.toString());
            finish(Activity.RESULT_CANCELED,result);
        }
    }
}
