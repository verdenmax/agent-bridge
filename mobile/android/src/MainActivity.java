package app.agentbridge;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Build;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import org.json.JSONObject;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

@SuppressWarnings("deprecation")
public final class MainActivity extends Activity {
    static { System.loadLibrary("bridge_mobile"); }
    static native void init(Context context);
    static native byte[] transport(byte[] key, byte[] input);
    private static final String ORIGIN="https://bridge.invalid/";
    private final ExecutorService localState=Executors.newSingleThreadExecutor();
    private final ExecutorService io=Executors.newFixedThreadPool(5);
    // Local QR decoding, sharing and document writes must not wait behind
    // long polls or a PC that has gone offline.
    private final ExecutorService media=Executors.newFixedThreadPool(2);
    // Rust cancels calls already in transport. Also invalidate calls still waiting
    // for an Android worker so they cannot start a fresh dial after disconnect.
    private volatile Object routeEpoch=new Object();
    private WebView web;
    private final Updates updates=new Updates(this,localState);
    private final MessageActions messages=new MessageActions(this,media);
    void readEnded(String token,boolean failed){
        if(web!=null)web.evaluateJavascript("window.messageReadEnded("+JSONObject.quote(token)+","+failed+")",null);
    }
    private final Dictation speech=new Dictation(this);
    void level(String token,int percent){
        if(web!=null)web.evaluateJavascript("window.voiceLevel("+JSONObject.quote(token)+","+percent+"/100)",null);
    }
    void preview(String token,String text){
        String value=JSONObject.quote(text).replace("\u2028","\\u2028").replace("\u2029","\\u2029");
        if(web!=null)web.evaluateJavascript("window.voicePreview("+JSONObject.quote(token)+","+value+")",null);
    }
    private byte[] key;
    private File host;
    private ScanPanel scanner;
    private ScanCamera camera;
    private boolean waitingPermission,resumed,stopped;
    private int scanRequest,scanCode=256;
    private ValueCallback<android.net.Uri[]> picker;
    // Only the system picker supplies a destination. No broad storage permission.
    private static final int EXPORT=10;
    private static final int PART=32768;
    // Keep full decoded chunks, packing short writes into the same blocks.
    // Growing a single buffer would briefly need 32 + 64 MiB for one file.
    static final class DocumentTransfer {
        final String token,name;
        final boolean clipboard,share;
        final Object handle=new Object();
        final List<byte[]> blocks=new ArrayList<>();
        int size;
        DocumentTransfer(String token,String name){this(token,name,false);}
        DocumentTransfer(String token,String name,boolean clipboard){
            this(token,name,clipboard,false);
        }
        DocumentTransfer(String token,String name,boolean clipboard,boolean share){
            this.token=token;this.name=name;this.clipboard=clipboard;this.share=share;
        }
        void append(byte[] bytes){
            for(int i=0;i<bytes.length;){
                int used=size%PART,n=Math.min(PART-used,bytes.length-i);
                if(n==PART)blocks.add(bytes);
                else{
                    if(used==0)blocks.add(new byte[PART]);
                    System.arraycopy(bytes,i,blocks.get(blocks.size()-1),used,n);
                }
                i+=n;size+=n;
            }
        }
        void writeTo(OutputStream out)throws IOException{
            if(out==null)throw new IOException();
            int left=size;
            for(byte[] block:blocks){
                int n=Math.min(left,PART);
                out.write(block,0,n);
                left-=n;
            }
        }
    }
    private volatile DocumentTransfer transfer;
    private int exportCall;
    private void cancelSave(String token){
        // Entering the system picker hands control to the user. A late close
        // from the viewer may only discard its own unfinished transfer.
        if(exportCall==0&&transfer!=null&&(token==null||token.equals(transfer.token)))transfer=null;
    }
    private void finishExport(int call,boolean saved){
        withPage(()->{
            if(exportCall!=call)return;
            exportCall=0;
            result(call,saved,saved?Boolean.TRUE:"SAVE_FAILED");
        });
    }
    private void publishDocument(int id,Object handle){
        // A queued task retains only its handle so cancelling can release the PNG
        // even while both media workers are busy with earlier requests.
        media.execute(()->{
            DocumentTransfer image=transfer;
            if(image==null||image.handle!=handle){result(id,false,"CANCELLED");return;}
            File file;
            try{file=image.share?MessageProvider.document(getApplicationContext(),image):
                MessageProvider.clipboardImage(getApplicationContext(),image);}
            catch(IOException|RuntimeException|OutOfMemoryError e){
                withPage(()->{
                    if(transfer!=image){result(id,false,"CANCELLED");return;}
                    transfer=null;result(id,false,image.share?"SHARE_FAILED":"COPY_FAILED");
                });return;
            }
            runOnUiThread(()->{
                if(transfer!=image||web==null||isFinishing()){
                    file.delete();result(id,false,"CANCELLED");return;
                }
                transfer=null;
                try{
                    if(!hasWindowFocus())throw new IllegalStateException();
                    // Only a random cache key goes to disk. The name is display metadata.
                    if(image.share){
                        android.net.Uri uri=MessageProvider.publish(this,file).buildUpon().appendQueryParameter("name",image.name).build();
                        Intent intent=new Intent(Intent.ACTION_SEND).setType(getContentResolver().getType(uri))
                            .putExtra(Intent.EXTRA_STREAM,uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        intent.setClipData(ClipData.newRawUri(image.name,uri));
                        startActivity(Intent.createChooser(intent,null));
                    }else{
                        ClipData clip=ClipData.newUri(getContentResolver(),"图片",MessageProvider.publish(this,file));
                        getSystemService(ClipboardManager.class).setPrimaryClip(clip);
                    }
                    result(id,true,true);
                }catch(RuntimeException e){file.delete();result(id,false,image.share?"SHARE_FAILED":"COPY_FAILED");}
            });
        });
    }
    private void savePart(int id,JSONObject req){
        if(exportCall!=0){result(id,false,"BUSY");return;}
        String token=req.optString("token");
        try{
            String name=req.getString("name");
            boolean clipboard="copyImagePart".equals(req.getString("action"));
            boolean share="shareFilePart".equals(req.getString("action"));
            int offset=req.getInt("offset");
            if((share||clipboard)&&(!hasWindowFocus()||(offset>0&&transfer==null))){
                cancelSave(token);result(id,false,"CANCELLED");return;
            }
            if(token.isEmpty()||name.isEmpty()||name.equals(".")||name.equals("..")||
                    name.contains("/")||name.contains("\\")||name.indexOf(0)>=0||
                    name.getBytes(StandardCharsets.UTF_8).length>255)throw new IOException();
            byte[] bytes=android.util.Base64.decode(req.getString("data"),android.util.Base64.NO_WRAP);
            boolean finish=req.getBoolean("finish");
            if(bytes.length>PART)throw new IOException();
            if(offset==0){
                if(transfer!=null&&token.equals(transfer.token))throw new IOException();
                transfer=new DocumentTransfer(token,name,clipboard,share);
            }
            if(transfer==null||transfer.clipboard!=clipboard||transfer.share!=share||!token.equals(transfer.token)||!name.equals(transfer.name)||
                    offset!=transfer.size||offset+bytes.length>64*1024*1024)throw new IOException();
            transfer.append(bytes);
            if(!finish){result(id,true,true);return;}
            if(clipboard||share){publishDocument(id,transfer.handle);return;}
            exportCall=id;
            Intent intent=new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE,name);
            startActivityForResult(intent,EXPORT);
        }catch(Exception|OutOfMemoryError e){
            exportCall=0;cancelSave(token);result(id,false,"SAVE_FAILED");
        }
    }
    private int notificationRequest;
    private String notificationPeer;
    private Object notificationEpoch;
    private String notice,noticePeer;
    private boolean restored;
    private void notice(Intent intent){
        String session=intent.getStringExtra("session");
        notice=session!=null&&session.matches("[a-z]+-[0-9a-f]{32}")?session:null;
        noticePeer=intent.getStringExtra("peer");
        intent.removeExtra("peer");
        intent.removeExtra("session");
    }
    @Override protected void onNewIntent(Intent intent){
        super.onNewIntent(intent);notice(intent);
        if(web!=null)web.evaluateJavascript("window.bridgeNotice?.()",null);
    }
    private void configureWeb(){
        web.setWebChromeClient(new WebChromeClient(){
            @Override public boolean onShowFileChooser(WebView v,ValueCallback<android.net.Uri[]> cb,FileChooserParams params){
                if(picker!=null||!(ORIGIN+"index.html").equals(v.getUrl()))return false;
                Intent pick=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE,true).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                picker=cb;
                try{startActivityForResult(pick,9);}catch(RuntimeException e){picker=null;cb.onReceiveValue(null);}
                return true;
            }
        });
    }
    @Override protected void onActivityResult(int code,int result,Intent data){
        super.onActivityResult(code,result,data);
        if(code==EXPORT){
            final int call=exportCall;
            final DocumentTransfer document=transfer;
            if(call==0||document==null)return;
            // Keep the save busy until the provider has closed the output.
            // A reopened viewer must not race a second write to the same URI.
            transfer=null;
            final android.net.Uri uri=data==null?null:data.getData();
            if(result!=RESULT_OK||uri==null||!"content".equals(uri.getScheme())){
                // A confirmed save without a writable destination must surface a failure.
                exportCall=0;result(call,false,result==RESULT_OK?"SAVE_FAILED":"CANCELLED");return;
            }
            media.execute(()->{
                try(OutputStream out=getContentResolver().openOutputStream(uri,"wt")){
                    document.writeTo(out);
                }catch(Exception|OutOfMemoryError e){finishExport(call,false);return;}
                finishExport(call,true);
            });
            return;
        }
        if(code!=9||picker==null)return;
        ValueCallback<android.net.Uri[]> cb=picker;picker=null;
        List<android.net.Uri> all=new ArrayList<>();
        if(result==RESULT_OK&&data!=null){
            android.content.ClipData items=data.getClipData();
            if(items!=null){
                for(int i=0;i<Math.min(5,items.getItemCount());i++)all.add(items.getItemAt(i).getUri());
            }else all.add(data.getData());
        }
        for(android.net.Uri uri:all){
            if(uri==null||!"content".equals(uri.getScheme())){cb.onReceiveValue(null);return;}
        }
        cb.onReceiveValue(all.isEmpty()?null:all.toArray(new android.net.Uri[0]));
    }
    private void notifications(int id,JSONObject req){
        if(!req.has("enabled")){result(id,true,ApprovalService.running);return;}
        if(!req.optBoolean("enabled")){
            // Keep the Android permission slot reserved until its callback, but
            // never start a service after a newer stop or a device change.
            notificationEpoch=null;
            stopService(new Intent(this,ApprovalService.class));result(id,true,false);return;
        }
        if(notificationRequest!=0){result(id,false,"BUSY");return;}
        String peer=req.optString("peer");
        if(Build.VERSION.SDK_INT>=33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED){
            notificationRequest=id;notificationPeer=peer;notificationEpoch=routeEpoch;
            try{requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},8);}
            catch(RuntimeException e){
                notificationRequest=0;notificationPeer=null;notificationEpoch=null;
                result(id,false,"NOTIFICATIONS");
            }
            return;
        }
        enableAlerts(id,peer);
    }
    private void enableAlerts(int id,String peer){
        try{
            android.app.NotificationManager manager=getSystemService(android.app.NotificationManager.class);
            android.app.NotificationChannel alerts=manager.getNotificationChannel("decisions");
            if(!manager.areNotificationsEnabled()||(alerts!=null&&alerts.getImportance()==android.app.NotificationManager.IMPORTANCE_NONE))
                throw new IllegalStateException();
            if(!host.isFile()||isFinishing()||isDestroyed())throw new IllegalStateException();
            startForegroundService(new Intent(this,ApprovalService.class).putExtra("peer",peer));
            result(id,true,true);
        }catch(RuntimeException e){result(id,false,"NOTIFICATIONS");}
    }


    // Background decisions must use the active host, never the startup preference.
    private static String hostId(JSONObject data,String key)throws org.json.JSONException{
        // JSONObject.getString would silently accept numeric or null IDs.
        Object id=data.get(key);
        if(!(id instanceof String)||((String)id).isEmpty())throw new org.json.JSONException("Invalid host");
        return (String)id;
    }
    static JSONObject activeHost(JSONObject data)throws org.json.JSONException{
        if(!data.has("entries")){
            hostId(data.getJSONObject("to"),"id");
            return data;
        }
        String active=hostId(data,"active");
        org.json.JSONArray entries=data.getJSONArray("entries");
        JSONObject selected=null;
        for(int i=0;i<entries.length();i++){
            JSONObject item=entries.getJSONObject(i).getJSONObject("target");
            if(active.equals(hostId(item.getJSONObject("to"),"id"))&&selected==null)selected=item;
        }
        if(selected==null)throw new org.json.JSONException("No active host");
        return selected;
    }
    static void save(File file, byte[] data) throws IOException {
        File tmp = new File(file.getParentFile(), file.getName()+".tmp");
        Files.write(tmp.toPath(), data);
        Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    }
    // The window paints through the bars. Only its contents move inside
    // the safe rectangle. Keep a single inset owner, including on rotation.
    private boolean sheetVisible;
    private int bottomInset,canvasColor,sheetColor;
    private void setSheetVisible(boolean visible){
        if(sheetVisible==visible)return;
        sheetVisible=visible;
        if(Build.VERSION.SDK_INT<30)getWindow().setNavigationBarColor(visible?sheetColor:canvasColor);
        else findViewById(android.R.id.content).invalidate();
    }
    private void systemBars(Window window,View root,int canvas){
        boolean light=canvas==Color.WHITE;
        boolean edge=Build.VERSION.SDK_INT>=30;
        window.setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(canvas));
        canvasColor=canvas;
        sheetColor=light?Color.WHITE:0xff303030;
        // The root also paints the status bar and cutouts. Only extend the
        // surface under the bottom system bar, never resize the WebView.
        android.graphics.Paint fill=new android.graphics.Paint();
        fill.setColor(sheetColor);
        root.setBackground(new android.graphics.drawable.ColorDrawable(canvas){
            @Override public void draw(android.graphics.Canvas target){
                super.draw(target);
                if(!sheetVisible||bottomInset==0)return;
                android.graphics.Rect bounds=getBounds();
                target.drawRect(bounds.left,bounds.bottom-bottomInset,bounds.right,bounds.bottom,fill);
            }
        });
        if(Build.VERSION.SDK_INT<35){
            int bar=edge?Color.TRANSPARENT:canvas;
            window.setStatusBarColor(bar);
            window.setNavigationBarColor(bar);
            if(Build.VERSION.SDK_INT>=28)window.setNavigationBarDividerColor(Color.TRANSPARENT);
        }
        if(!edge){
            window.getDecorView().setSystemUiVisibility(light?
                View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR|View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR:0);
            return;
        }
        window.setDecorFitsSystemWindows(false);
        // No scrolling content under the three-button bar needs a contrast scrim.
        window.setNavigationBarContrastEnforced(false);
        if(Build.VERSION.SDK_INT<35)window.setStatusBarContrastEnforced(false);
        WindowInsetsController bars=window.getInsetsController();
        if(bars!=null){
            int icons=WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS|
                WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            bars.setSystemBarsAppearance(light?icons:0,icons);
            bars.show(WindowInsets.Type.statusBars());
        }
        // Resize the measured WebView. Pass zeroed insets on both keyboard
        // show and hide so it never subtracts an already handled inset.
        int handled=WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout()|WindowInsets.Type.ime();
        root.setOnApplyWindowInsetsListener((v,insets)->{
            android.graphics.Insets i=insets.getInsets(handled);
            int bottom=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout()).bottom;
            if(bottomInset!=bottom){bottomInset=bottom;v.invalidate();}
            v.setPadding(i.left,i.top,i.right,i.bottom);
            return new WindowInsets.Builder(insets).setInsets(handled,android.graphics.Insets.NONE).build();
        });
    }
    private static String assetType(String file){
        switch(file){
            case "index.html":return "text/html";
            case "style.css":case "harnesses.css":case "katex.css":return "text/css";
            case "app.js":case "phone.js":case "history-cache.js":case "offline-files.js":case "devices.js":case "quota.js":case "tour.js":
            case "relay.js":case "file-source.js":case "file-cards.js":case "files.js":
            case "archive.js":case "office-binary.js":case "office.js":case "html-preview.js":case "preview.js":case "pdf-reader.js":
            case "pdf-fonts.js":case "markdown-parser.js":case "agent.js":case "navigation.js":case "conversation.js":
            case "message-actions.js":case "pickers.js":case "katex.js":case "math.js":
                return "text/javascript";
            default:return null;
        }
    }
    // Keep Android's launch surface over the unpainted local WebView. Let
    // rendering proceed normally and never wait for the paired computer.
    private static final class LaunchFrame extends WebView.VisualStateCallback {
        private boolean ready;
        private Runnable dismiss;
        LaunchFrame(Activity activity){
            activity.getSplashScreen().setOnExitAnimationListener(surface->{
                if(ready){surface.remove();return;}
                dismiss=surface::remove;
                surface.postDelayed(()->onComplete(0),2000);
            });
        }
        @Override public void onComplete(long id){
            ready=true;
            if(dismiss!=null){dismiss.run();dismiss=null;}
        }
    }
    @Override public void onCreate(Bundle state) {
        boolean night=(getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
            == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        if(night)setTheme(android.R.style.Theme_Material_NoActionBar);
        super.onCreate(state);
        int canvas=night?0xff101010:Color.WHITE;
        systemBars(getWindow(),findViewById(android.R.id.content),canvas);
        restored=state!=null;
        init(getApplicationContext());
        File identity=new File(getNoBackupFilesDir(),"device.key");
        host=new File(getNoBackupFilesDir(),"host.json");
        try {
            if (!identity.exists()) {
                byte[] bytes=new byte[32];
                new SecureRandom().nextBytes(bytes);
                save(identity,bytes);
            }
            key=Files.readAllBytes(identity.toPath());
            if (key.length!=32) throw new IOException();
        } catch(IOException e) {
            TextView fatal=new TextView(this);
            fatal.setText("无法读取设备身份。请检查应用存储。");
            setContentView(fatal);
            return;
        }
        web=new WebView(this);
        web.setBackgroundColor(canvas);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setJavaScriptEnabled(true);
        // Only the bundled app origin can retain local task read positions.
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setCacheMode(WebSettings.LOAD_NO_CACHE);
        // Allow pinch magnification without legacy buttons covering the composer.
        web.getSettings().setBuiltInZoomControls(true);
        web.getSettings().setDisplayZoomControls(false);
        LaunchFrame launch=Build.VERSION.SDK_INT>=31?new LaunchFrame(this):null;
        web.setWebViewClient(new WebViewClient(){
            @Override public void onPageFinished(WebView v,String url){
                if(v==web&&launch!=null)v.postVisualStateCallback(0,launch);
            }
            @Override public boolean onRenderProcessGone(WebView v,RenderProcessGoneDetail detail){
                if(launch!=null)launch.onComplete(0);
                if(v==web)showRecovery(v);
                return true;
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest r){ return true; }
            @Override public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest r){
                String url=r.getUrl().toString();
                String file=url.startsWith(ORIGIN)?url.substring(ORIGIN.length()):"";
                String mime=assetType(file);
                if (mime!=null && r.getMethod().equals("GET")) {
                    try { return new WebResourceResponse(mime,"UTF-8",getAssets().open(file)); }
                    catch(IOException ignored){}
                }
                return new WebResourceResponse("text/plain","UTF-8",null);
            }
        });
        notice(getIntent());configureWeb();
        web.addJavascriptInterface(new Shell(),"BridgeNative");
        setContentView(web);
        web.loadUrl(ORIGIN+"index.html");
    }
    // A terminated renderer cannot be reused. Retrying creates a fresh owner
    // so late transport replies cannot match request IDs in the new page.
    private void showRecovery(WebView lost){
        routeEpoch=null;web=null;
        setSheetVisible(false);
        picker=null;notificationRequest=0;
        // A document picker may still be in front of the lost renderer.
        // Its result belongs to this activity and can finish without the page.
        cancelSave(null);
        if(scanRequest!=0)finishScan(false,"CANCELLED");
        messages.background();speech.cancel();OfflineSpeech.background();
        ViewGroup parent=(ViewGroup)lost.getParent();
        if(parent!=null)parent.removeView(lost);
        lost.destroy();
        if(isFinishing()||isDestroyed())return;
        ScrollView scroll=new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout column=new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER);
        int space=Math.round(24*getResources().getDisplayMetrics().density);
        column.setPadding(space,space,space,space);
        TextView message=new TextView(this);
        message.setText("页面进程已停止。未发送的草稿可能丢失，重新打开后请先核对最近的操作。");
        message.setPadding(0,0,0,space);
        message.setTextSize(17);
        Button retry=new Button(this);
        retry.setText("重新打开");
        retry.setOnClickListener(v->{v.setEnabled(false);recreate();});
        column.addView(message);column.addView(retry);
        scroll.addView(column);
        setContentView(scroll);
    }
    private void withPage(Runnable action){
        runOnUiThread(()->{if(web!=null&&!isFinishing())action.run();});
    }
    private void respond(int id, JSONObject result) {
        final String quoted=JSONObject.quote(result.toString()).replace("\u2028","\\u2028").replace("\u2029","\\u2029");
        withPage(()->web.evaluateJavascript("window.bridgeResult("+id+",JSON.parse("+quoted+"))",null));
    }
    void result(int id, boolean ok, Object data) {
        try { respond(id,new JSONObject().put("ok",ok).put(ok?"data":"error",data)); }
        catch(Exception ignored){}
    }
    public final class Shell {
        // Local appearance only. No transport call, pending request or color input.
        @JavascriptInterface public void sheetVisible(boolean visible){
            withPage(()->setSheetVisible(visible));
        }
        @JavascriptInterface public void post(String raw) {
            // Large single-message exports are rendered locally. The
            // existing bound still applies to every other type of request.
            if(raw.length()>642*1024)return;
            final Object epoch=routeEpoch;
            if(epoch==null)return;
            final long queued=android.os.SystemClock.elapsedRealtime();
            try{
                final JSONObject req=new JSONObject(raw);
                final int id=req.getInt("id");
                final String action=req.getString("action");
                if(raw.length()>100000&&!"historyCache".equals(action)&&!"fileCache".equals(action)&&!("shareMessage".equals(action)&&
                    "pdf".equals(req.optString("format")))){result(id,false,"BAD_INPUT");return;}
                ExecutorService pool=io;
                // Keep local actions responsive even when all network workers are busy.
                switch(action){
                    case "copyImagePart":case "shareFilePart":case "savePart":withPage(()->savePart(id,req));return;
                    case "cancelSave":withPage(()->{cancelSave(req.optString("token"));result(id,true,true);});return;
                    case "notifications":withPage(()->notifications(id,req));return;
                    case "noticeTarget":withPage(()->{
                        if(req.optBoolean("peek")){
                            result(id,true,restored?req.optString("active"):noticePeer==null?JSONObject.NULL:noticePeer);
                            restored=false;
                            return;
                        }
                        boolean same=noticePeer!=null&&noticePeer.equals(req.optString("peer"));
                        result(id,true,same&&notice!=null?notice:JSONObject.NULL);notice=noticePeer=null;
                    });return;
                    case "systemSettings":withPage(()->{
                        try{
                            startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                android.net.Uri.fromParts("package",getPackageName(),null)));
                            result(id,true,true);
                        }catch(RuntimeException e){result(id,false,"NO_HANDLER");}
                    });return;
                    case "permissionStatus":
                        result(id,true,new JSONObject()
                            .put("camera",checkSelfPermission(Manifest.permission.CAMERA)==PackageManager.PERMISSION_GRANTED)
                            .put("microphone",checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED));
                        return;
                    case "scan":withPage(()->scan(id));return;
                    case "disconnect":
                        routeEpoch=new Object();
                        // Retire unfinished exports and shares before acknowledging
                        // the switch. A chooser already presented belongs to the OS.
                        withPage(()->{cancelSave(null);messages.background();});
                        pool=localState;break;
                    case "fileCache":case "historyCache":case "identity":case "load":case "save":case "forget":case "takeTour":pool=localState;break;
                    case "appInfo":case "releases":case "checkAsset":case "downloadUpdate":
                    case "pauseUpdate":case "updateProgress":
                    case "installUpdate":case "openLink":updates.handle(id,req);return;
                    case "readMessage":case "stopReading":case "shareMessage":case "cancelShare":
                        withPage(()->messages.perform(id,req));return;
                    case "microphoneSettings":case "recognitionSettings":
                    case "dictate":case "finishVoice":case "cancelVoice":
                        withPage(()->speech.perform(id,req));return;
                }
                pool.execute(()->{
                    try {
                        switch(action){
                            case "fileCache":case "historyCache":
                                result(id,true,HistoryCache.perform(getNoBackupFilesDir(),req));break;
                            case "takeTour":
                                android.content.SharedPreferences prefs=getPreferences(MODE_PRIVATE);
                                boolean first=!prefs.getBoolean("offeredTour",false);
                                if(first)prefs.edit().putBoolean("offeredTour",true).apply();
                                result(id,true,first);
                                break;
                            case "load":
                                if(Files.notExists(host.toPath())){result(id,true,JSONObject.NULL);break;}
                                JSONObject book=new JSONObject(new String(Files.readAllBytes(host.toPath()),StandardCharsets.UTF_8));
                                activeHost(book);
                                result(id,true,book);
                                break;
                            case "save":
                                JSONObject dest;
                                String peer;
                                try{
                                    dest=req.getJSONObject("target");
                                    peer=activeHost(dest).getJSONObject("to").getString("id");
                                }catch(org.json.JSONException invalid){result(id,false,"BAD_TICKET");break;}
                                boolean routeOnly=req.optBoolean("routeOnly");
                                if(routeOnly){
                                    if(Files.notExists(host.toPath())){result(id,false,"STALE_BINDING");break;}
                                    JSONObject old=new JSONObject(new String(Files.readAllBytes(host.toPath()),StandardCharsets.UTF_8));
                                    if(!activeHost(old).getJSONObject("to").getString("id").equals(peer)){
                                        result(id,false,"STALE_BINDING");break;
                                    }
                                }
                                // Keep the current host and its alerts together on a failed write.
                                save(host,dest.toString().getBytes(StandardCharsets.UTF_8));
                                if(!routeOnly)stopService(new Intent(MainActivity.this,ApprovalService.class));
                                result(id,true,true);break;
                            case "forget":
                                Files.deleteIfExists(host.toPath());
                                stopService(new Intent(MainActivity.this,ApprovalService.class));
                                result(id,true,true);break;
                            default:
                                // The JS caller waits 39s and Rust allows 35s per call.
                                if("rpc".equals(action)&&(epoch!=routeEpoch||android.os.SystemClock.elapsedRealtime()-queued>=4000)){
                                    result(id,false,"OFFLINE");break;
                                }
                                byte[] data=transport(key,raw.getBytes(StandardCharsets.UTF_8));
                                respond(id,new JSONObject(new String(data,StandardCharsets.UTF_8)));
                        }
                    } catch(Exception e){
                        boolean storage="fileCache".equals(action)||"historyCache".equals(action)||"load".equals(action)||"save".equals(action)||"forget".equals(action);
                        result(id,false,storage?"DEVICE_STORAGE":"OFFLINE");
                    }
                });
            }catch(org.json.JSONException|java.util.concurrent.RejectedExecutionException ignored){}
        }
    }
    private void scan(int id){
        // A bridge post can arrive after onStop or while the window is paused.
        if(stopped){result(id,false,"CANCELLED");return;}
        if(scanRequest!=0){result(id,false,"CAMERA_UNAVAILABLE");return;}
        scanRequest=id;
        openScanner();
    }
    @Override public void onRequestPermissionsResult(int code,String[] p,int[] grants){
        super.onRequestPermissionsResult(code,p,grants);
        if(web==null)return;
        if(code==Dictation.PERMISSION){
            speech.permission(grants.length==1&&grants[0]==PackageManager.PERMISSION_GRANTED);return;
        }
        if(code==8&&notificationRequest!=0){
            int id=notificationRequest;notificationRequest=0;
            String peer=notificationPeer;notificationPeer=null;
            Object epoch=notificationEpoch;notificationEpoch=null;
            if(epoch==null||epoch!=routeEpoch)result(id,false,"STALE_BINDING");
            else if(grants.length==1&&grants[0]==PackageManager.PERMISSION_GRANTED)enableAlerts(id,peer);
            else result(id,false,"NOTIFICATIONS");
            return;
        }
        if(code!=scanCode||scanRequest==0||!waitingPermission)return;
        waitingPermission=false;
        if(checkSelfPermission(Manifest.permission.CAMERA)==PackageManager.PERMISSION_GRANTED)openScanner();
        else if(grants.length==0)finishScan(false,"CANCELLED");
        else finishScan(false,shouldShowRequestPermissionRationale(Manifest.permission.CAMERA)?
            "CAMERA_DENIED":"CAMERA_PERMISSION");
    }
    private void finishScan(int owner,boolean ok,Object value){
        if(owner==scanRequest)finishScan(ok,value);
    }
    private void finishScan(boolean ok,Object value){
        int id=scanRequest;scanRequest=0;waitingPermission=false;
        // Retire both permission and back callbacks. Low codes belong to other prompts.
        scanCode=scanCode==65535?256:scanCode+1;
        if("CAMERA_PERMISSION".equals(value)&&checkSelfPermission(Manifest.permission.CAMERA)==PackageManager.PERMISSION_GRANTED)
            value="CAMERA_UNAVAILABLE";
        if(camera!=null){camera.close();camera=null;}
        if(scanner!=null){
            if(scanner.getParent() instanceof ViewGroup)((ViewGroup)scanner.getParent()).removeView(scanner);
            scanner=null;
            if(web!=null)web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        }
        if(id!=0)result(id,ok,value);
    }
    private void openScanner(){
        // Permission callbacks may precede onResume and a focused window.
        if(scanRequest==0||waitingPermission||!resumed||!hasWindowFocus()||web==null||isFinishing())return;
        if(checkSelfPermission(Manifest.permission.CAMERA)!=PackageManager.PERMISSION_GRANTED){
            if(scanner!=null){finishScan(false,"CAMERA_PERMISSION");return;}
            waitingPermission=true;
            try{requestPermissions(new String[]{Manifest.permission.CAMERA},scanCode);}
            catch(RuntimeException e){finishScan(false,"CAMERA_PERMISSION");}
            return;
        }
        try{
            if(scanner==null){
                // Share the Activity's accelerated, inset-aware surface and back handling.
                int owner=scanRequest;
                scanner=new ScanPanel(this,
                    v->finishScan(owner,false,"CANCELLED"),
                    v->finishScan(owner,true,new JSONObject(java.util.Collections.singletonMap("manual",true))));
                web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
                scanner.setClickable(true);
                addContentView(scanner,new FrameLayout.LayoutParams(-1,-1));
                camera=new ScanCamera(scanner,(ok,value)->finishScan(owner,ok,value));
            }
            camera.resume();
        }catch(RuntimeException e){finishScan(false,"CAMERA_UNAVAILABLE");}
    }
    @Override public void onWindowFocusChanged(boolean focused){
        super.onWindowFocusChanged(focused);
        if(focused)openScanner();
    }
    @Override protected void onResume(){
        super.onResume();stopped=false;resumed=true;openScanner();
    }
    @Override public void onBackPressed(){
        if(scanRequest!=0){finishScan(false,"CANCELLED");return;}
        if(web==null){super.onBackPressed();return;}
        int before=scanCode;
        web.evaluateJavascript("window.bridgeBack?.()===true", handled->{
            if("true".equals(handled)||web==null||isFinishing()||stopped||before!=scanCode)return;
            // The scan tap can reach the UI thread before this asynchronous reply.
            if(scanRequest!=0)finishScan(false,"CANCELLED");
            else super.onBackPressed();
        });
    }
    @Override protected void onPause(){resumed=false;if(camera!=null)camera.pause();super.onPause();}
    @Override protected void onStop(){
        stopped=true;
        // A full-screen permission prompt may stop us. Once it has answered,
        // cancel on leaving even if the window never regained focus.
        if(scanRequest!=0&&!waitingPermission)finishScan(false,"CANCELLED");
        // A delayed copy must not overwrite another app's clipboard on return.
        // The document picker can put this activity in the background during a save.
        if(transfer!=null&&(transfer.clipboard||transfer.share))transfer=null;
        messages.background();speech.cancel();OfflineSpeech.background();super.onStop();
    }
    @Override protected void onDestroy(){
        speech.cancel();
        if(scanRequest!=0)finishScan(false,"CANCELLED");
        transfer=null;exportCall=0;
        if(picker!=null){picker.onReceiveValue(null);picker=null;}
        routeEpoch=null;updates.close();io.shutdown();media.shutdown();localState.shutdown();
        if(web!=null){web.removeJavascriptInterface("BridgeNative");web.destroy();web=null;}
        super.onDestroy();
    }
}
