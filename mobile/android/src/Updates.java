package app.agentbridge;

import android.content.Intent;
import android.content.pm.*;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.DigestOutputStream;
import java.util.Locale;
import java.util.concurrent.*;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** User-initiated only. No session data, cookies or caller-supplied download URLs. */
@SuppressWarnings("deprecation")
final class Updates {
    private final MainActivity host;
    private final Executor local;
    private final ExecutorService worker=new ThreadPoolExecutor(1,1,0,TimeUnit.SECONDS,new ArrayBlockingQueue<Runnable>(2));
    private String checked,expected,verified;
    Updates(MainActivity host,Executor local){this.host=host;this.local=local;}
    void close(){worker.shutdownNow();}
    private static void fetch(String address,OutputStream out,int limit,int seconds)throws IOException{
        URL url=new URL(address);
        long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(seconds);
        for(int hop=0;hop<4;hop++){
            if(!ReleasePolicy.trusted(url))throw new IOException();
            HttpsURLConnection c=(HttpsURLConnection)url.openConnection();
            try{
                c.setInstanceFollowRedirects(false);
                c.setUseCaches(false);
                c.setConnectTimeout(8000);c.setReadTimeout(12000);
                c.setRequestProperty("User-Agent","AgentBridge-Android");
                int status=c.getResponseCode();
                if(status==301||status==302||status==303||status==307||status==308){
                    url=new URL(url,c.getHeaderField("Location"));continue;
                }
                if(status!=200||c.getContentLengthLong()>limit)throw new IOException();
                try(InputStream in=c.getInputStream()){
                    byte[] buf=new byte[32768];
                    for(int n;(n=in.read(buf))!=-1;){
                        if(Thread.currentThread().isInterrupted()||System.nanoTime()>deadline||(limit-=n)<0)throw new IOException();
                        out.write(buf,0,n);
                    }
                }
                return;
            }finally{c.disconnect();}
        }
        throw new IOException();
    }
    private static String text(String url,int limit)throws IOException{
        ByteArrayOutputStream out=new ByteArrayOutputStream();
        fetch(url,out,limit,25);
        return out.toString(StandardCharsets.UTF_8.name());
    }
    private void launch(int id,Intent intent,boolean settings){
        host.runOnUiThread(()->{
            if(host.isFinishing()||host.isDestroyed()||!host.hasWindowFocus()){
                host.result(id,false,"CANCELLED");return;
            }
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
        Executor queue=op.equals("appInfo")||op.equals("openLink")?local:worker;
        try{queue.execute(()->{
            try{
                // A tap must never open an installer/browser minutes after a slow download.
                if(System.nanoTime()-queued>TimeUnit.SECONDS.toNanos(4)){
                    host.result(id,false,"CANCELLED");return;
                }
                Object result=process(id,req);
                if(result!=null)host.result(id,true,result);
            }catch(SecurityException e){host.result(id,false,"SIGNATURE");}
            catch(IllegalArgumentException e){host.result(id,false,"BAD_UPDATE");}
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
            launch(id,new Intent(Intent.ACTION_VIEW,Uri.parse(uri.toASCIIString())).addCategory(Intent.CATEGORY_BROWSABLE),false);
            return null;
        }
        if(op.equals("releases")){
            // Only the app's own completed or abandoned download names are eligible for cleanup.
            File[] stale=host.getCacheDir().listFiles((dir,name)->name.matches("([a-f0-9]{64}|incoming-[0-9]+)\\.apk"));
            long cutoff=System.currentTimeMillis()-TimeUnit.DAYS.toMillis(1);
            if(stale!=null)for(File file:stale)if(file.lastModified()<cutoff)file.delete();
            return text(ReleasePolicy.ROOT+".atom",1024*1024);
        }
        PackageManager pm=host.getPackageManager();
        String pkg=host.getPackageName();
        int flags=Build.VERSION.SDK_INT>=28?PackageManager.GET_SIGNING_CERTIFICATES:PackageManager.GET_SIGNATURES;
        PackageInfo app=pm.getPackageInfo(pkg,flags);
        if(op.equals("appInfo"))return new JSONObject().put("name",pm.getApplicationLabel(host.getApplicationInfo()).toString()).put("version","v"+app.versionName);
        String tag=req.getString("tag");
        if(!ReleasePolicy.newer(tag,"v"+app.versionName))throw new IllegalArgumentException();
        String root=ReleasePolicy.ROOT+"/download/"+tag+"/", asset=ReleasePolicy.asset(pkg);
        if(op.equals("checkAsset")){
            String previous=expected,installedCandidate=verified;
            checked=expected=verified=null;
            expected=ReleasePolicy.checksum(text(root+"SHA256SUMS.txt",65536),asset);
            if(expected==null)return false;
            checked=tag;
            if(ReleasePolicy.reusable(tag,expected,installedCandidate,previous,UpdateProvider.file(host,expected).isFile())){
                verified=tag;
                return "verified";
            }
            return true;
        }
        if(!tag.equals(checked)||expected==null)throw new IllegalArgumentException();
        File apk=UpdateProvider.file(host,expected);
        if(op.equals("downloadUpdate")){
            verified=null;
            File tmp=File.createTempFile("incoming-",".apk",host.getCacheDir());
            try{
                MessageDigest sha=MessageDigest.getInstance("SHA-256");
                try(OutputStream out=new DigestOutputStream(new FileOutputStream(tmp),sha)){
                    fetch(root+asset,out,128*1024*1024,200);
                }
                StringBuilder hex=new StringBuilder();
                for(byte b:sha.digest())hex.append(String.format(Locale.ROOT,"%02x",b&255));
                if(!expected.equals(hex.toString()))throw new IllegalArgumentException();
                PackageInfo next=pm.getPackageArchiveInfo(tmp.getAbsolutePath(),flags);
                if(next==null||!ReleasePolicy.matches(expected,hex.toString(),code(app),code(next),pkg,
                  next.packageName,tag,next.versionName,signers(app),signers(next)))throw new SecurityException();
                Files.move(tmp.toPath(),apk.toPath(),StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);
                verified=tag;
                return true;
            }finally{tmp.delete();}
        }
        if(!op.equals("installUpdate")||!tag.equals(verified)||!apk.isFile())throw new IllegalArgumentException();
        if(!pm.canRequestPackageInstalls()){
            launch(id,new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,Uri.parse("package:"+pkg)),true);
        }else{
            launch(id,new Intent(Intent.ACTION_VIEW).setDataAndType(UpdateProvider.uri(host,expected),UpdateProvider.MIME)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),false);
        }
        return null;
    }
}
