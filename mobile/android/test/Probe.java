package app.ownercheck;
import app.agentbridge.ScanPanelProbe;
import android.app.*;
import android.content.*;
import android.os.*;
import android.view.*;
import android.webkit.WebView;
import android.net.Uri;
import android.graphics.BitmapFactory;
import android.graphics.pdf.PdfRenderer;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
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
    private void checkSystemBars(Activity app)throws Exception{
        if(Build.VERSION.SDK_INT<30)return;
        String canvas=js("getComputedStyle(document.getElementById('welcome')).backgroundColor");
        runOnMainSync(()->{
            View root=app.findViewById(android.R.id.content);
            View window=app.getWindow().getDecorView();
            WindowInsets insets=web.getRootWindowInsets();
            android.graphics.Insets safe=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout());
            int[] position=new int[2];
            web.getLocationInWindow(position);
            if(!insets.isVisible(WindowInsets.Type.statusBars())||
               position[1]!=safe.top||window.getHeight()-position[1]-web.getHeight()!=safe.bottom)
                throw new AssertionError("system bars overlap or duplicate spacing");
            int color=((android.graphics.drawable.ColorDrawable)root.getBackground()).getColor();
            if(Build.VERSION.SDK_INT>=31){
                android.util.TypedValue splash=new android.util.TypedValue();
                if(!app.getTheme().resolveAttribute(android.R.attr.windowSplashScreenBackground,splash,true)||splash.data!=color)
                    throw new AssertionError("launch background differs from page");
            }
            String rgb="rgb("+android.graphics.Color.red(color)+", "+android.graphics.Color.green(color)+", "+android.graphics.Color.blue(color)+")";
            if(!JSONObject.quote(rgb).equals(canvas)||app.getWindow().isNavigationBarContrastEnforced())
                throw new AssertionError("system bar background differs from page");
        });
    }
    // Sample the root layer underneath the transparent bars. The WebView
    // must retain its frame while only the bottom strip changes color.
    private void checkSheet(Activity app)throws Exception{
        if(Build.VERSION.SDK_INT<30)return;
        View root=app.findViewById(android.R.id.content);
        int height=Integer.parseInt(js("innerHeight"));
        for(boolean open:new boolean[]{true,false}){
            String expected=js("(()=>{const d=document.getElementById('fileViewer');"+
                (open?"d.showModal();":"d.close();")+"return getComputedStyle("+
                (open?"d":"document.body")+").backgroundColor})()");
            runOnMainSync(()->{
                int h=root.getHeight();
                android.graphics.Bitmap line=android.graphics.Bitmap.createBitmap(1,h,android.graphics.Bitmap.Config.ARGB_8888);
                root.getBackground().draw(new android.graphics.Canvas(line));
                int bottom=line.getPixel(0,h-1),top=line.getPixel(0,0);
                line.recycle();
                String rgb="rgb("+android.graphics.Color.red(bottom)+", "+android.graphics.Color.green(bottom)+", "+android.graphics.Color.blue(bottom)+")";
                if(top!=((android.graphics.drawable.ColorDrawable)root.getBackground()).getColor()||
                    root.getPaddingBottom()>0&&!JSONObject.quote(rgb).equals(expected))
                    throw new AssertionError("sheet background missed the safe area");
            });
            if(height!=Integer.parseInt(js("innerHeight")))throw new AssertionError("sheet resized the page");
        }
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
    private void queuedCalls()throws Exception{
        try(DatagramSocket sink=new DatagramSocket(0,InetAddress.getByName("127.0.0.1"))){
            sink.setSoTimeout(12000);
            js("native({action:'identity'}).then(id=>{"+
                "const target={v:2,relay:false,to:{id,addrs:[]},rendezvous:'127.0.0.1:"+sink.getLocalPort()+"'};"+
                "Promise.all(Array.from({length:11},(_,i)=>native({action:'rpc',target,body:"+
                "i===10?{op:'send',id:'never',session:'test',text:'discard'}:{op:'list'}})"+
                ".then(()=>false,e=>e.message==='OFFLINE'))).then(flags=>window.queueCancelled=flags.every(Boolean));});");
            sink.receive(new DatagramPacket(new byte[64],64));
            js("native({action:'notifications'})"+
                ".then(()=>native({action:'shareMessage',format:'text',text:'一条消息'}))"+
                ".then(()=>native({action:'disconnect'}))"+
                ".then(()=>window.queueDisconnected=true);");
            until("window.queueCancelled&&window.queueDisconnected",12);
        }
    }
    // Only unfinished chunks. Never open the system document provider here.
    private void checkPartialExports()throws Exception{
        js("(async()=>{"+
            "const part=(token,offset,name='附件.txt')=>native({action:'savePart',token,offset,name,data:'QQ==',finish:false});"+
            "const cancel=token=>native({action:'cancelSave',token});"+
            "const rejected=(...args)=>part(...args).then(()=>false,e=>e.message==='SAVE_FAILED');"+
            "await part('old',0);await cancel('old');if(!await rejected('old',1))return false;"+
            "await part('new',0);await cancel('old');if(!await rejected('old',1))return false;"+
            "await part('new',1);if(!await rejected('new',2,'其他.txt'))return false;"+
            "await part('dup',0);if(!await rejected('dup',0))return false;"+
            "const clip=(token,offset)=>native({action:'copyImagePart',token,offset,name:'附件.txt',data:'QQ==',finish:false});"+
            "await clip('clip',0);if(!await rejected('clip',1))return false;"+
            "await clip('old-image',0);await cancel('old-image');"+
            "if(!await clip('old-image',1).then(()=>false,e=>e.message==='CANCELLED'))return false;"+
            "await part('switch',0);await native({action:'disconnect'});return rejected('switch',1);"+
            "})().then(ok=>window.checkedPartialExports=ok);");
        until("window.checkedPartialExports",12);
    }
    // Observe the OS boundary, never launch a recipient from an admission test.
    private void checkChoosers()throws Exception{
        ArrayBlockingQueue<Intent> captured=new ArrayBlockingQueue<>(1);
        AtomicBoolean unavailable=new AtomicBoolean();
        ActivityMonitor monitor=new ActivityMonitor(){
            private boolean retry;
            @Override public ActivityResult onStartActivity(Intent intent){
                if(!Intent.ACTION_CHOOSER.equals(intent.getAction())&&
                   !Intent.ACTION_CREATE_DOCUMENT.equals(intent.getAction()))return null;
                captured.offer(intent);
                if(unavailable.get())throw new ActivityNotFoundException();
                if(Intent.ACTION_CREATE_DOCUMENT.equals(intent.getAction())){
                    if(retry)return new ActivityResult(Activity.RESULT_OK,new Intent());
                    retry=true;
                }
                return new ActivityResult(Activity.RESULT_CANCELED,null);
            }
        };
        addMonitor(monitor);
        try{
            // Cancel a multi-part document, then confirm a same-name empty one without a URI.
            for(int n=1;n<=2;n++){
                js("(async()=>{const save={action:'savePart',token:'save"+n+"',name:'附件.txt'},multi="+(n==1)+";"+
                   "if(multi)await native({...save,offset:0,data:btoa('A'.repeat(32768)),finish:false});"+
                   "return native({...save,offset:multi?32768:0,data:multi?'Qg==':'',finish:true})})()"+
                   ".catch(e=>window.saveError=e.message)");
                Intent save=captured.poll(12,TimeUnit.SECONDS);
                if(save==null||!Intent.ACTION_CREATE_DOCUMENT.equals(save.getAction())||
                   !save.hasCategory(Intent.CATEGORY_OPENABLE)||!"附件.txt".equals(save.getStringExtra(Intent.EXTRA_TITLE)))
                    throw new AssertionError("save picker");
                until("window.saveError==='"+(n==1?"CANCELLED":"SAVE_FAILED")+"'",12);
            }
            for(String format:new String[]{"text","image","pdf"}){
                if(format.equals("text"))queuedCalls();
                else js("native({action:'shareMessage',format:'"+format+"',text:'一条消息'+('"+format+"'==='pdf'?'\\nline'.repeat(100):'')})");
                Intent chooser=captured.poll(30,TimeUnit.SECONDS);
                if(chooser==null)throw new AssertionError("missing chooser "+format);
                Intent send=chooser.getParcelableExtra(Intent.EXTRA_INTENT);
                if(send==null||!Intent.ACTION_SEND.equals(send.getAction()))throw new AssertionError("share intent");
                if(format.equals("text")){
                    if(!"一条消息".equals(send.getStringExtra(Intent.EXTRA_TEXT)))throw new AssertionError("shared text");
                    continue;
                }
                Uri uri=send.getParcelableExtra(Intent.EXTRA_STREAM);
                if(uri==null||!"app.agentbridge.messages".equals(uri.getAuthority())||
                   (send.getFlags()&(Intent.FLAG_GRANT_WRITE_URI_PERMISSION|Intent.FLAG_GRANT_READ_URI_PERMISSION))
                     !=Intent.FLAG_GRANT_READ_URI_PERMISSION)throw new AssertionError("attachment grant");
                ContentResolver resolver=getTargetContext().getContentResolver();
                try(ParcelFileDescriptor file=resolver.openFileDescriptor(uri,"r")){
                    if(format.equals("pdf")){
                        PdfRenderer pdf=new PdfRenderer(file);
                        try{if(pdf.getPageCount()<2)throw new AssertionError("single-page PDF");}
                        finally{pdf.close();}
                    }else{
                        BitmapFactory.Options meta=new BitmapFactory.Options();
                        meta.inJustDecodeBounds=true;BitmapFactory.decodeFileDescriptor(file.getFileDescriptor(),null,meta);
                        if(meta.outWidth!=1080||meta.outHeight<=96)throw new AssertionError("image export");
                    }
                }
            }
            unavailable.set(true);
            js("native({action:'shareMessage',format:'image',text:'未打开分享面板'})"+
               ".catch(e=>window.shareFailure=e.message)");
            until("window.shareFailure==='SHARE_FAILED'",30);
            Intent chooser=captured.poll();
            if(chooser==null)throw new AssertionError("missing failed chooser");
            Intent send=chooser.getParcelableExtra(Intent.EXTRA_INTENT);
            Uri uri=send.getParcelableExtra(Intent.EXTRA_STREAM);
            try(ParcelFileDescriptor file=getTargetContext().getContentResolver().openFileDescriptor(uri,"r")){
                throw new AssertionError("abandoned image still readable");
            }catch(FileNotFoundException|SecurityException expected){}
        }finally{removeMonitor(monitor);}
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
            checkSystemBars(app);
            checkSheet(app);
            runOnMainSync(()->{
                if(!web.getSettings().getBuiltInZoomControls()||web.getSettings().getDisplayZoomControls())
                    throw new AssertionError("pinch zoom without overlay buttons");
                ScanPanelProbe.check(app);
            });
            // The test APK only drives the embedded UI. Production Iroh carries the conversation.
            js("native({action:'appInfo'}).then(info=>window.checkedVersion=info.version)");
            until("window.checkedVersion?.startsWith('v')",15);
            for(String name:new String[]{"menu_contract.js","math_contract.js","cache_contract.js"}){
                try(BufferedReader script=new BufferedReader(new InputStreamReader(
                        getContext().getAssets().open(name),"UTF-8"))){
                    StringBuilder source=new StringBuilder();
                    for(String line;(line=script.readLine())!=null;)source.append(line).append('\n');
                    js("window.probeResult=null;Promise.resolve(\n"+source+"\n).then("+
                       "v=>window.probeResult=v,e=>window.probeResult=String(e));void 0");
                    until("window.probeResult!==null",15);
                    String value=js("window.probeResult");
                    if(!"true".equals(value))throw new AssertionError(name+": "+value);
                }
            }
            String engine=request("engine",read);
            boolean cx=engine.equals("codex");
            if(cx){
                js("native({action:'permissionStatus'}).then(s=>window.canScan=s.camera&&s.microphone)");
                until("window.canScan",15);
                js("document.getElementById('scan').click()");
                ScanPanelProbe.expectPreview(this,app);
                runOnMainSync(()->{
                    if(!app.hasWindowFocus())throw new AssertionError("scanner lost focus");
                    // Dispatch only to this Activity. Never inject a global key into another app.
                    app.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN,KeyEvent.KEYCODE_BACK));
                    app.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_UP,KeyEvent.KEYCODE_BACK));
                    ViewGroup root=app.findViewById(android.R.id.content);
                    if(root.getChildCount()!=1||root.getChildAt(0)!=web)
                        throw new AssertionError("back did not close scanner");
                });
                until("!document.getElementById('scan').disabled&&document.getElementById('welcomeError').textContent===''",15);
                // Deliver a real scan post while the asynchronous back result is pending.
                js("(()=>{const back=window.bridgeBack;window.bridgeBack=()=>{window.bridgeBack=back;"+
                    "const scan=document.getElementById('scan');scan.click();window.pendingBack=scan.disabled;return false;};})()");
                runOnMainSync(()->{
                    app.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN,KeyEvent.KEYCODE_BACK));
                    app.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_UP,KeyEvent.KEYCODE_BACK));
                });
                until("window.pendingBack&&!document.getElementById('scan').disabled&&document.getElementById('welcomeError').textContent===''",15);
                runOnMainSync(()->{
                    ViewGroup root=app.findViewById(android.R.id.content);
                    if(!app.hasWindowFocus()||app.isFinishing()||root.getChildCount()!=1||root.getChildAt(0)!=web)
                        throw new AssertionError("delayed back left scanner or activity");
                });
                checkPartialExports();
                checkChoosers();
                // Empty emulator, no speech service required. Use the real microphone lifecycle,
                // decoder and JNI. Never infer transcription accuracy from a silent emulator.
                js("window.prevVoice=window.voicePreview;window.prevLevel=window.voiceLevel;"+
                    "window.voicePreview=()=>{window.micReady=true};"+
                    "window.voiceLevel=(t,v)=>{if(t===testToken&&v>=0&&v<=1)window.frameReady=true};"+
                    "window.testToken='b'.repeat(32);native({action:'dictate',token:testToken,offline:true})"+
                    ".then(()=>window.voiceDone='unexpected').catch(e=>window.voiceDone=e.message)");
                until("window.micReady||window.voiceDone",35);
                until("window.micReady&&window.frameReady",5);
                // Finish while the model may still be starting. Capture readiness
                // alone no longer proves that the JNI decoder loaded successfully.
                js("native({action:'finishVoice',token:testToken})");
                until("window.voiceDone==='NO_SPEECH'",35);
                // The next recording must be able to acquire the microphone
                // immediately after cancellation, without an old meter frame.
                for(String token:new String[]{"c","d"}){
                    js("window.voiceDone=null;window.frameReady=false;window.testToken='"+token+"'.repeat(32);"+
                        "native({action:'dictate',token:testToken,offline:true}).catch(e=>window.voiceDone=e.message)");
                    until("window.frameReady",8);
                    js("native({action:'cancelVoice',token:testToken})");
                    until("window.voiceDone==='CANCELLED'",5);
                }
                js("window.voicePreview=window.prevVoice;window.voiceLevel=window.prevLevel");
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
            until("document.querySelector('#tour .quiet')",20);
            js("document.querySelector('#tour .quiet').click()");
            until("!document.getElementById('tour')",5);
            if(!js("!document.getElementById('messages').innerText.includes('PCAGAIN') && !document.getElementById('messages').innerText.includes('PCDRAFT')").equals("true"))throw new AssertionError("draft");
            if(cx){
                js("document.getElementById('switcher').click()");
                until("document.getElementById('disconnect').offsetHeight>0",10);
                js("document.getElementById('disconnect').click()");
                String alerts="document.querySelector('#modal[open] .noticeSettings [role=switch]')";
                until(alerts+"?.getAttribute('aria-checked')==='false'",20);
                js(alerts+".click()");
                until(alerts+"?.getAttribute('aria-checked')==='true'",25);
                js("document.getElementById('close').click()");
                until("!document.querySelector('dialog[open]')",5);
                until("(native({action:'notifications'}).then(v=>window.listening=v),window.listening)",20);
                // A rejected replacement must not stop the current subscription.
                // Receiving the real approval below verifies that it still works.
                js("native({action:'save',target:{to:{id:42}}}).catch(e=>window.rejectedSave=e.message)");
                until("window.rejectedSave==='BAD_TICKET'",10);
                until("!document.getElementById('policy').disabled && !document.getElementById('policy').hidden",15);
                js("document.getElementById('policy').click();Array.from(document.querySelectorAll('#choicePanel button')).find(b=>b.innerText==='接收审批与提问').click()");
                // Confirmations ignore the opening tap. Wait for the same enabled
                // action a user can press, without depending on the guard duration.
                until("document.querySelector('#modal[open] #dialogBody button.primary:enabled')",10);
                js("document.querySelector('#modal[open] #dialogBody button.primary:enabled').click()");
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
            if(cx){
                until("(native({action:'notifications'}).then(v=>window.listening=v),!window.listening)",35);
                NotificationManager manager=app.getSystemService(NotificationManager.class);
                long end=System.currentTimeMillis()+10000;
                while(manager.getActiveNotifications().length!=0){
                    if(System.currentTimeMillis()>=end)throw new AssertionError("Stale notification after revocation");
                    Thread.sleep(500);
                }
            }
            note.println("revoked");
            result.putString("summary","PASS WebView pairing, two-way messages, revocation");
            finish(Activity.RESULT_OK,result);
        }catch(Throwable e){
            // Expose only source locations to CI. Do not print WebView content,
            // a pairing ticket or an exception containing a native request.
            result.putString("issue",e.getClass().getSimpleName());
            for(StackTraceElement frame:e.getStackTrace()){
                if(Probe.class.getName().equals(frame.getClassName())&&frame.getLineNumber()>0&&
                   !"until".equals(frame.getMethodName())&&!"js".equals(frame.getMethodName())){
                    result.putInt("probeLine",frame.getLineNumber());
                    break;
                }
            }
            finish(Activity.RESULT_CANCELED,result);
        }
    }
}
