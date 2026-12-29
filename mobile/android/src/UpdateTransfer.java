//! Guide: docs/components/clients.md
package app.agentbridge;

import java.io.*;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** One writer for a release. Never publish partial bytes through UpdateProvider. */
final class UpdateTransfer {
    static final int LIMIT=128*1024*1024;
    private static final Pattern RANGE=Pattern.compile("bytes ([0-9]{1,10})-([0-9]{1,10})/([0-9]{1,10})");
    private static final Pattern OWNED=Pattern.compile("([a-f0-9]{64}|incoming-([0-9]+|v[0-9.]{5,20}(-beta\\.[0-9]{1,6})?-[a-f0-9]{64}))\\.apk");
    interface Source { HttpURLConnection open(long offset)throws IOException; }

    final String tag;
    private volatile boolean paused;
    volatile boolean verifying;
    volatile long bytes,total;
    private volatile long rate,measured;
    private long previous;

    UpdateTransfer(String tag){this.tag=tag;}
    void pause(){paused=true;}
    boolean paused(){return paused;}
    boolean mayBeComplete(){return bytes>0&&(total<0||bytes==total);}
    long speed(){
        return paused||verifying||System.nanoTime()-measured>TimeUnit.SECONDS.toNanos(2)?0:rate;
    }
    private void report(long count){
        long now=System.nanoTime(),elapsed=now-measured;
        bytes=count;
        if(elapsed>=TimeUnit.MILLISECONDS.toNanos(400)){
            rate=(count-previous)*1000000000L/elapsed;
            measured=now;previous=count;
        }
    }

    static File incoming(File dir,String tag,String digest){
        return new File(dir,"incoming-"+tag+"-"+digest+".apk");
    }
    static void retain(File dir,File part,File complete)throws IOException{
        File[] owned=dir.listFiles((parent,name)->OWNED.matcher(name).matches());
        if(owned==null)throw new IOException();
        for(File f:owned)if(!f.equals(part)&&!f.equals(complete)&&f.isFile())Files.deleteIfExists(f.toPath());
    }
    static String digest(File file)throws Exception{
        MessageDigest sha=MessageDigest.getInstance("SHA-256");
        int remaining=LIMIT;
        try(InputStream in=new FileInputStream(file)){
            byte[] buf=new byte[65536];
            for(int n;(n=in.read(buf))!=-1;){
                if((remaining-=n)<0)throw new IllegalArgumentException();
                sha.update(buf,0,n);
            }
        }
        StringBuilder hex=new StringBuilder();
        for(byte b:sha.digest())hex.append(String.format(Locale.ROOT,"%02x",b&255));
        return hex.toString();
    }

    static HttpURLConnection connect(String address,long offset)throws IOException{
        URL url=new URL(address);
        for(int hop=0;hop<4;hop++){
            if(!ReleasePolicy.trusted(url))throw new IOException();
            HttpURLConnection c=(HttpURLConnection)url.openConnection();
            try{
                c.setInstanceFollowRedirects(false);
                c.setUseCaches(false);
                c.setConnectTimeout(8000);c.setReadTimeout(12000);
                c.setRequestProperty("User-Agent","AgentBridge-Android");
                c.setRequestProperty("Accept-Encoding","identity");
                if(offset>0)c.setRequestProperty("Range","bytes="+offset+"-");
                int status=c.getResponseCode();
                if(status!=301&&status!=302&&status!=303&&status!=307&&status!=308)return c;
                url=new URL(url,c.getHeaderField("Location"));
            }catch(IOException|RuntimeException e){c.disconnect();throw e;}
            c.disconnect();
        }
        throw new IOException();
    }
    // Only the status code crosses into the local UI, never a response body.
    static final class HttpFailure extends IOException {
        final int status;
        HttpFailure(int status){this.status=status;}
        String reason(boolean manifest){
            if(status==429)return "UPDATE_LIMIT";
            if(status==403)return "UPDATE_DENIED";
            if(status==404&&manifest)return "UPDATE_MANIFEST";
            return "UPDATE_SERVICE";
        }
    }
    static String text(String address,int limit)throws IOException{
        return text(offset->connect(address,offset),limit);
    }
    static String text(Source source,int limit)throws IOException{
        long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(25);
        HttpURLConnection c=source.open(0);
        try{
            int status=c.getResponseCode();
            if(status!=200)throw new HttpFailure(status);
            long length=c.getContentLengthLong();
            if(length>limit)throw new IOException();
            try(InputStream in=c.getInputStream()){
                ByteArrayOutputStream out=new ByteArrayOutputStream();
                byte[] buf=new byte[16384];
                for(int n;(n=in.read(buf))!=-1;){
                    if(System.nanoTime()>deadline||(limit-=n)<0)throw new IOException();
                    out.write(buf,0,n);
                }
                if(length>=0&&out.size()!=length)throw new EOFException();
                return out.toString(StandardCharsets.UTF_8.name());
            }
        }finally{c.disconnect();}
    }
    private static long rangeTotal(String header,long offset,long length){
        Matcher m=RANGE.matcher(header==null?"":header);
        if(!m.matches()||Long.parseLong(m.group(1))!=offset)return -1;
        long end=Long.parseLong(m.group(2)),size=Long.parseLong(m.group(3));
        return size>offset&&end==size-1&&(length<0||length==size-offset)?size:-1;
    }
    static final class StorageFailure extends IOException {
        StorageFailure(IOException cause){super(cause);}
    }
    private static RandomAccessFile openPart(File part)throws StorageFailure{
        try{return new RandomAccessFile(part,"rw");}
        catch(IOException e){throw new StorageFailure(e);}
    }
    void download(File part,Source source)throws IOException{
        long deadline=System.nanoTime()+TimeUnit.MINUTES.toNanos(30);
        long offset=part.length();
        if(offset>=LIMIT)offset=0;
        while(!paused){
            bytes=offset;
            HttpURLConnection c=source.open(offset);
            try{
                int status=c.getResponseCode();
                long length=c.getContentLengthLong();
                if(offset>0&&(status==206||status==416)){
                    total=status==206?rangeTotal(c.getHeaderField("Content-Range"),offset,length):-1;
                    if(total<0){offset=0;continue;} // Retry once without Range. Keep old bytes until a 200.
                }else if(status==200){
                    offset=0;total=length;
                }else throw new IOException();
                if(total>LIMIT||total==0||length>LIMIT)throw new IOException();
                try(InputStream in=c.getInputStream()){
                    if(paused)break;
                    bytes=previous=offset;measured=System.nanoTime();
                    // When a 200 ignores Range, overwrite from zero but keep the old
                    // suffix until EOF. A short read must not discard a longer prefix.
                    try(RandomAccessFile out=openPart(part)){
                        if(offset>0){
                            if(out.length()!=offset)throw new IOException();
                            try{out.seek(offset);}catch(IOException e){throw new StorageFailure(e);}
                        }
                        byte[] buf=new byte[65536];
                        for(int n;(n=in.read(buf))!=-1;){
                            if(paused||System.nanoTime()>deadline)throw new InterruptedIOException();
                            if(bytes+n>LIMIT||(total>0&&bytes+n>total))throw new IllegalArgumentException();
                            try{out.write(buf,0,n);}
                            catch(IOException e){throw new StorageFailure(e);}
                            report(bytes+n);
                        }
                        if(paused||bytes==0||total>0&&bytes!=total)throw new EOFException();
                        try{if(out.length()>bytes)out.setLength(bytes);}
                        catch(IOException e){throw new StorageFailure(e);}
                    }
                    verifying=true;
                    return;
                }
            }finally{c.disconnect();}
        }
        throw new InterruptedIOException();
    }
}
