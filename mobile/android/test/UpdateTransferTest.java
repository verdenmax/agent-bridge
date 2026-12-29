//! Guide: docs/testing.md
package app.agentbridge;

import java.io.*;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;

public final class UpdateTransferTest {
    private static void check(boolean ok){if(!ok)throw new AssertionError();}
    private static HttpURLConnection reply(int status,String range,long length,String data)throws IOException{
        return reply(status,range,length,new ByteArrayInputStream(data.getBytes()));
    }
    private static HttpURLConnection reply(int status,String range,long length,InputStream data)throws IOException{
        return new HttpURLConnection(new URL(ReleasePolicy.ROOT)){
            public void disconnect(){}
            public void connect(){}
            public boolean usingProxy(){return false;}
            public int getResponseCode(){return status;}
            public String getHeaderField(String name){return range;}
            public long getContentLengthLong(){return length;}
            public InputStream getInputStream(){return data;}
        };
    }
    public static void main(String[] args)throws Exception{
        String tag="v0.1.0-beta.10",key=String.join("",Collections.nCopies(64,"f"));
        File dir=Files.createTempDirectory("update-test").toFile();
        File part=UpdateTransfer.incoming(dir,tag,key),apk=new File(dir,key+".apk");
        byte[] full="abcdef".getBytes();
        try{
            check(UpdateTransfer.text(n->reply(200,null,-1,"list"),4).equals("list"));
            for(int status:new int[]{403,404,429,503}){
                try{
                    UpdateTransfer.text(n->reply(status,null,-1,"unavailable"),32);
                    throw new AssertionError("accepted HTTP error");
                }catch(UpdateTransfer.HttpFailure e){
                    check(e.reason(true).equals(status==403?"UPDATE_DENIED":status==404?"UPDATE_MANIFEST":
                        status==429?"UPDATE_LIMIT":"UPDATE_SERVICE"));
                    if(status==404)check(e.reason(false).equals("UPDATE_SERVICE"));
                }
            }
            try{
                UpdateTransfer.text(n->reply(200,null,8,"list"),8);
                throw new AssertionError("truncated manifest");
            }catch(EOFException expected){}
            try{
                new UpdateTransfer(tag).download(new File(dir,"missing/part"),n->reply(200,null,1,"x"));
                throw new AssertionError("missing cache directory");
            }catch(UpdateTransfer.StorageFailure expected){}
            try{
                new UpdateTransfer(tag).download(part,n->reply(200,null,6,"abc"));
                throw new AssertionError("truncated file");
            }catch(EOFException expected){}
            check(part.length()==3);
            for(String restart:new String[]{"","a","ab"}){
                try{
                    new UpdateTransfer(tag).download(part,n->{check(n==3);return reply(200,null,6,restart);});
                    throw new AssertionError("short restart");
                }catch(EOFException expected){}
                check(Arrays.equals("abc".getBytes(),Files.readAllBytes(part.toPath())));
            }
            UpdateTransfer resumed=new UpdateTransfer(tag);
            resumed.download(part,n->{check(n==3);return reply(206,"bytes 3-5/6",3,"def");});
            check(resumed.bytes==6&&resumed.total==6&&resumed.verifying);
            check(Arrays.equals(full,Files.readAllBytes(part.toPath())));
            check(UpdateTransfer.digest(part).equals("bef57ec7f53a6d40beb640a780a639c83bc29ac8a9816f1fc6c5c6dcd93c4721"));
            for(int status:new int[]{200,206,416}){
                int[] calls={0};
                new UpdateTransfer(tag).download(part,n->{
                    check(n==(calls[0]++==0?6:0));
                    if(n!=0&&status!=200)return reply(status,"bytes 1-4/5",4,"oops");
                    return reply(200,null,-1,"abcdef");
                });
                check(Arrays.equals(full,Files.readAllBytes(part.toPath())));
            }
            // A successful shorter replacement must not inherit the old tail.
            new UpdateTransfer(tag).download(part,n->reply(200,null,3,"123"));
            check(Arrays.equals("123".getBytes(),Files.readAllBytes(part.toPath())));
            // The final read can pause or fail after all APK bytes reached disk.
            // Only a known short response can skip a fresh local integrity check.
            for(boolean pause:new boolean[]{true,false})for(long length:new long[]{6,-1,9}){
                UpdateTransfer last=new UpdateTransfer(tag);
                InputStream body=new FilterInputStream(new ByteArrayInputStream(full)){
                    @Override public int read(byte[] b,int off,int len)throws IOException{
                        int n=super.read(b,off,len);
                        if(n<0){
                            if(!pause)throw new InterruptedIOException();
                            last.pause();
                        }
                        return n;
                    }
                };
                try{
                    last.download(part,n->reply(200,null,length,body));
                    throw new AssertionError("interruption at EOF");
                }catch(EOFException|InterruptedIOException expected){}
                check(last.paused()==pause&&last.mayBeComplete()==(length!=9));
                check(Arrays.equals(full,Files.readAllBytes(part.toPath())));
            }
            UpdateTransfer stopped=new UpdateTransfer(tag);
            try{
                stopped.download(part,n->{stopped.pause();return reply(200,null,1,"x");});
                throw new AssertionError("paused");
            }catch(InterruptedIOException expected){}
            check(!stopped.mayBeComplete());
            try{
                new UpdateTransfer(tag).download(part,n->reply(200,null,UpdateTransfer.LIMIT+1,"x"));
                throw new AssertionError("oversized");
            }catch(IOException expected){}
            File unrelated=new File(dir,"export.apk"),legacy=new File(dir,"incoming-123.apk");
            check(apk.createNewFile()&&unrelated.createNewFile()&&legacy.createNewFile());
            UpdateTransfer.retain(dir,part,apk);
            check(part.length()==6&&apk.exists()&&!legacy.exists());
            UpdateTransfer.retain(dir,UpdateTransfer.incoming(dir,"v1.0.0",key),null);
            check(!part.exists()&&!apk.exists()&&unrelated.exists());
        }finally{
            for(File f:dir.listFiles())Files.delete(f.toPath());
            Files.delete(dir.toPath());
        }
        System.out.println("PASS update transfer: resume, Range fallback, pause, size and cache ownership");
    }
}
