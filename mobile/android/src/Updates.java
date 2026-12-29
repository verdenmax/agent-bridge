//! Guide: docs/components/clients.md
package app.agentbridge;

import android.content.Intent;
import android.content.pm.*;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import java.io.*;
import java.net.*;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.concurrent.*;
import org.json.JSONObject;

/** User-initiated only. No session data, cookies or caller-supplied download URLs. */
@SuppressWarnings("deprecation")
final class Updates {
    private final MainActivity host;
    private final Executor local;
    // A recreated Activity must wait until the previous writer closes its file.
    private static final ExecutorService worker=new ThreadPoolExecutor(1,1,0,TimeUnit.SECONDS,new ArrayBlockingQueue<Runnable>(2));
    private String checked,expected,verified;
    private volatile String verifiedDigest;
    private boolean recheckPart;
    Updates(MainActivity host,Executor local){this.host=host;this.local=local;}
    private volatile boolean closed;
    private volatile UpdateTransfer transfer;
    void close(){
        closed=true;
        UpdateTransfer current=transfer;
        if(current!=null)current.pause();
    }
    private void progress(int id,String tag,boolean pause){
        UpdateTransfer current=transfer;
        if(current==null||!current.tag.equals(tag)){host.result(id,false,"CANCELLED");return;}
        if(pause)current.pause();
        try{
            host.result(id,true,new JSONObject().put("bytes",current.bytes).put("total",current.total)
                .put("speed",current.speed()).put("verifying",current.verifying));
        }catch(Exception e){host.result(id,false,"UPDATE_FAILED");}
    }
    private void launch(int id,Intent intent,boolean settings,File apk){
        String digest=verifiedDigest;
        host.runOnUiThread(()->{
            if(closed||host.isFinishing()||host.isDestroyed()||!host.hasWindowFocus()||
               apk!=null&&!digest.equals(verifiedDigest)){
                host.result(id,false,"CANCELLED");return;
            }
            // The OS can evict a cache entry between verification and UI dispatch.
            if(apk!=null&&!apk.isFile()){host.result(id,false,"BAD_UPDATE");return;}
            try{
                host.startActivity(intent);
                host.result(id,!settings,settings?"INSTALL_PERMISSION":true);
            }catch(RuntimeException e){host.result(id,false,"NO_HANDLER");}
        });
    }
    void handle(int id,JSONObject req){
        long queued=System.nanoTime();
        // A release lookup or download must not block links and local version
        // reads. Keep the entire update and install sequence on one worker.
        String op=req.optString("action");
        if(op.equals("updateProgress")||op.equals("pauseUpdate")){
            progress(id,req.optString("tag"),op.equals("pauseUpdate"));return;
        }
        Executor queue=op.equals("appInfo")||op.equals("openLink")?local:worker;
        try{queue.execute(()->{
            try{
                // A tap must never open an installer/browser minutes after a slow download.
                if(closed||System.nanoTime()-queued>TimeUnit.SECONDS.toNanos(4)){
                    host.result(id,false,"CANCELLED");return;
                }
                Object result=process(id,req);
                if(result!=null)host.result(id,true,result);
            }catch(SecurityException e){host.result(id,false,"SIGNATURE");}
            catch(IllegalArgumentException e){host.result(id,false,"BAD_UPDATE");}
            catch(UpdateTransfer.StorageFailure e){host.result(id,false,"UPDATE_STORAGE");}
            catch(UpdateTransfer.HttpFailure e){host.result(id,false,e.reason(op.equals("checkAsset")));}
            catch(Exception e){host.result(id,false,"UPDATE_FAILED");}
        });}catch(RejectedExecutionException e){host.result(id,false,"CANCELLED");}
    }
    private static Signature[] signers(PackageInfo info){
        if(Build.VERSION.SDK_INT<28)return info.signatures;
        return info.signingInfo==null?null:info.signingInfo.getApkContentsSigners();
    }
    private static long code(PackageInfo info){return Build.VERSION.SDK_INT<28?info.versionCode:info.getLongVersionCode();}
    private Object process(int id,JSONObject req)throws Exception{
        String op=req.getString("action");
        if(op.equals("openLink")){
            URI uri=new URI(req.getString("url"));
            if(uri.getHost()==null||uri.getUserInfo()!=null||
              !("https".equals(uri.getScheme())||"http".equals(uri.getScheme())))throw new IllegalArgumentException();
            launch(id,new Intent(Intent.ACTION_VIEW,Uri.parse(uri.toASCIIString())).addCategory(Intent.CATEGORY_BROWSABLE),false,null);
            return null;
        }
        boolean lookup=op.equals("checkAsset");
        // A fresh lookup supersedes the last offer even if the feed or manifest fails.
        if(lookup||op.equals("releases"))checked=expected=verified=verifiedDigest=null;
        if(op.equals("releases"))return UpdateTransfer.text(ReleasePolicy.ROOT+".atom",1024*1024);
        PackageManager pm=host.getPackageManager();
        String pkg=host.getPackageName();
        int flags=Build.VERSION.SDK_INT>=28?PackageManager.GET_SIGNING_CERTIFICATES:PackageManager.GET_SIGNATURES;
        PackageInfo app=pm.getPackageInfo(pkg,flags);
        if(op.equals("appInfo"))return new JSONObject().put("name",pm.getApplicationLabel(host.getApplicationInfo()).toString()).put("version","v"+app.versionName);
        String tag=req.getString("tag");
        File cache=host.getCacheDir();
        if(lookup&&tag.equals("v"+app.versionName)){
            UpdateTransfer.retain(cache,null,null);
            return false;
        }
        if(!ReleasePolicy.newer(tag,"v"+app.versionName))throw new IllegalArgumentException();
        String root=ReleasePolicy.ROOT+"/download/"+tag+"/", asset=ReleasePolicy.asset(pkg);
        if(lookup){
            expected=ReleasePolicy.checksum(UpdateTransfer.text(root+"SHA256SUMS.txt",65536),asset);
            // An incomplete manifest or a missing channel says nothing about existing progress.
            if(expected==null)return false;
            checked=tag;
        }
        if(!tag.equals(checked)||expected==null)throw new IllegalArgumentException();
        File apk=UpdateProvider.file(host,expected),part=UpdateTransfer.incoming(cache,tag,expected);
        boolean download=op.equals("downloadUpdate");
        if(lookup||download&&recheckPart){
            recheckPart=false;
            if(lookup)UpdateTransfer.retain(cache,part,apk);
            // A process stop or pause can fall between the final write and EOF.
            // Resume can arrive directly, without a second release lookup.
            if(apk.isFile()||part.isFile()){
                File candidate=apk.isFile()?apk:part;
                if(candidate.length()<=UpdateTransfer.LIMIT&&expected.equals(UpdateTransfer.digest(candidate))){
                    verify(candidate,app,flags,tag,expected);
                    publish(candidate,apk,tag);
                    if(!candidate.equals(part))Files.deleteIfExists(part.toPath());
                    return lookup?"verified":Boolean.TRUE;
                }
                if(candidate.equals(apk)||candidate.length()>=UpdateTransfer.LIMIT)
                    Files.deleteIfExists(candidate.toPath());
            }
            if(lookup)return new JSONObject().put("partial",part.length());
        }
        if(download){
            verified=verifiedDigest=null;
            UpdateTransfer active=new UpdateTransfer(tag);
            transfer=active;
            try{
                if(closed)active.pause();
                active.download(part,offset->UpdateTransfer.connect(root+asset,offset));
                verify(part,app,flags,tag,UpdateTransfer.digest(part));
                publish(part,apk,tag);
                return true;
            }catch(IOException e){
                recheckPart=active.mayBeComplete();
                if(!active.paused())throw e;
                return new JSONObject().put("paused",true).put("partial",part.length());
            }catch(IllegalArgumentException e){
                Files.deleteIfExists(part.toPath());throw e;
            }finally{transfer=null;}
        }
        if(!op.equals("installUpdate")||!ReleasePolicy.reusable(tag,expected,verified,verifiedDigest,apk.isFile()))
            throw new IllegalArgumentException();
        verify(apk,app,flags,tag,UpdateTransfer.digest(apk));
        if(!pm.canRequestPackageInstalls()){
            launch(id,new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,Uri.parse("package:"+pkg)),true,apk);
        }else{
            launch(id,new Intent(Intent.ACTION_VIEW).setDataAndType(UpdateProvider.uri(host,expected),UpdateProvider.MIME)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),false,apk);
        }
        return null;
    }
    private void verify(File file,PackageInfo installed,int flags,String tag,String actual)throws Exception{
        try{
            if(!expected.equals(actual))throw new IllegalArgumentException();
            PackageInfo next=host.getPackageManager().getPackageArchiveInfo(file.getAbsolutePath(),flags);
            if(next==null||!ReleasePolicy.matches(expected,actual,code(installed),code(next),host.getPackageName(),
                next.packageName,tag,next.versionName,signers(installed),signers(next)))throw new SecurityException();
        }catch(SecurityException|IllegalArgumentException e){
            Files.deleteIfExists(file.toPath());throw e;
        }
    }
    private void publish(File candidate,File apk,String tag)throws IOException{
        if(!candidate.equals(apk))Files.move(candidate.toPath(),apk.toPath(),
            StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);
        verified=tag;verifiedDigest=expected;
    }
}
