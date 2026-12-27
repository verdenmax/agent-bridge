package app.agentbridge;

import android.app.*;
import android.content.Intent;
import android.os.IBinder;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Explicitly enabled cross-device messaging. No prompt, command or action on the lock screen. */
public final class ApprovalService extends Service {
    static volatile boolean running;
    private static final int STATUS=720, PENDING=721;
    private static final String CONNECTION="connection", DECISIONS="decisions";
    private NotificationManager manager;
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private volatile boolean closed;
    private boolean started;
    private String peer;

    @Override public IBinder onBind(Intent intent){return null;}
    @Override public void onCreate(){
        super.onCreate();
        manager=getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CONNECTION,"电脑连接",NotificationManager.IMPORTANCE_LOW));
        manager.createNotificationChannel(new NotificationChannel(DECISIONS,"审批与提问",NotificationManager.IMPORTANCE_HIGH));
    }
    private PendingIntent open(String session){
        Intent i=new Intent(this,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP|Intent.FLAG_ACTIVITY_CLEAR_TOP);
        i.putExtra("peer",peer);
        if(session!=null)i.putExtra("session",session);
        return PendingIntent.getActivity(this,session==null?STATUS:PENDING,i,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);
    }
    private Notification.Builder base(String channel){
        return new Notification.Builder(this,channel).setSmallIcon(android.R.drawable.stat_notify_chat)
            .setVisibility(Notification.VISIBILITY_SECRET).setShowWhen(false);
    }
    private Notification status(String text){
        PendingIntent stop=PendingIntent.getService(this,0,new Intent(this,ApprovalService.class).setAction("stop"),PendingIntent.FLAG_IMMUTABLE);
        return base(CONNECTION).setContentTitle("Agent Bridge").setContentText(text).setContentIntent(open(null))
            .addAction(new Notification.Action.Builder(null,"停止提醒",stop).build()).setOngoing(true).setOnlyAlertOnce(true).build();
    }
    @Override public int onStartCommand(Intent intent,int flags,int startId){
        if(intent==null||"stop".equals(intent.getAction())){stopSelf();return START_NOT_STICKY;}
        if(started)return START_NOT_STICKY;
        peer=intent.getStringExtra("peer");
        if(peer==null){stopSelf();return START_NOT_STICKY;}
        started=true;
        try{
            startForeground(STATUS,status("正在连接电脑…"));
            running=true;
            worker.execute(this::listen);
        }catch(RuntimeException e){stopSelf();}
        return START_NOT_STICKY;
    }
    private byte[] read(String name)throws Exception{
        return Files.readAllBytes(new File(getNoBackupFilesDir(),name).toPath());
    }
    private void listen(){
        try{
            MainActivity.init(getApplicationContext());
            byte[] key=read("device.key");
            String since=null;
            int failures=0;
            boolean online=false;
            while(!closed){
                try{
                    if(!manager.areNotificationsEnabled()||manager.getNotificationChannel(DECISIONS).getImportance()==NotificationManager.IMPORTANCE_NONE)break;
                    // Follow a route preference change only for the same paired host.
                    JSONObject target=MainActivity.activeHost(new JSONObject(new String(read("host.json"),StandardCharsets.UTF_8)));
                    if(!peer.equals(target.getJSONObject("to").getString("id")))break;
                    JSONObject body=new JSONObject().put("op","alerts").put("since",since);
                    JSONObject req=new JSONObject().put("action","rpc").put("target",target).put("body",body);
                    byte[] frame=req.toString().getBytes(StandardCharsets.UTF_8);
                    // Stop can race reading the saved host or serializing the request.
                    // Don't start a new dial for the retired host after a switch.
                    if(closed)return;
                    byte[] raw=MainActivity.transport(key,frame);
                    if(closed)return;
                    JSONObject reply=new JSONObject(new String(raw,StandardCharsets.UTF_8));
                    if(!reply.getBoolean("ok")){
                        if("DENIED".equals(reply.optString("error")))break;
                        throw new java.io.IOException();
                    }
                    JSONObject data=reply.getJSONObject("data");
                    String cursor=data.getString("cursor");
                    // Teardown can run while a reply is being parsed. Serialize
                    // publication (including PendingIntent updates) with removal.
                    synchronized(this){
                        if(closed)return;
                        if(!online)manager.notify(STATUS,status("正在接收审批与提问"));
                        if(!cursor.equals(since)){
                            JSONArray items=data.getJSONArray("items");
                            if(items.length()==0)manager.cancel(PENDING);
                            else manager.notify(PENDING,base(DECISIONS).setContentTitle("有待处理的审批或提问")
                                .setContentText("打开应用核对并回复").setAutoCancel(true)
                                .setContentIntent(open(items.getJSONObject(0).getString("session"))).build());
                        }
                    }
                    failures=0;online=true;since=cursor;
                }catch(Exception offline){
                    synchronized(this){
                        if(closed||++failures>=12)break;
                        manager.cancel(PENDING);
                        if(online||failures==1)manager.notify(STATUS,status("正在重新连接电脑…"));
                    }
                    online=false;since=null;
                    Thread.sleep(Math.min(30000,1000L<<Math.min(failures,5)));
                }
            }
        }catch(Exception ignored){/* Stopping or no longer paired. */}
        finally{if(!closed)stopSelf();}
    }
    @Override public synchronized void onDestroy(){
        closed=true;running=false;
        worker.shutdownNow();
        manager.cancel(PENDING);
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
