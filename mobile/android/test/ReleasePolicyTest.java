package app.agentbridge;

import java.net.URL;
import java.util.Collections;

public final class ReleasePolicyTest {
    private static void check(boolean ok){if(!ok)throw new AssertionError();}
    public static void main(String[] args)throws Exception{
        String old="v0.1.0-beta.2",tag="v0.1.0-beta.10";
        check(ReleasePolicy.newer(tag,old)&&ReleasePolicy.newer("v0.1.0",tag));
        for(String bad:new String[]{old,"v0.0.9","v0.1.0-beta.01",tag+"/x","../v5.0.0",tag+"\n"}){
            check(!ReleasePolicy.newer(bad,old));
        }
        check(ReleasePolicy.trusted(new URL(ReleasePolicy.ROOT)));
        check(ReleasePolicy.trusted(new URL("https://release-assets.githubusercontent.com/asset")));
        for(String url:new String[]{"http://github.com/", "https://user@github.com/", "https://github.com.evil.test/", "https://github.com:8080/"}){
            check(!ReleasePolicy.trusted(new URL(url)));
        }
        String prod=ReleasePolicy.asset("app.agentbridge"),preview=ReleasePolicy.asset("app.agentbridge.preview");
        String hash=String.join("",Collections.nCopies(64,"f"));
        String sums=hash+"  "+prod+"\n";
        check(ReleasePolicy.checksum(sums,preview)==null);
        check(hash.equals(ReleasePolicy.checksum(sums,prod)));
        check(ReleasePolicy.checksum(sums.replace(prod,prod+".bad"),prod)==null);
        try{ReleasePolicy.checksum(sums+sums,prod);throw new AssertionError();}catch(IllegalArgumentException good){}
        check(ReleasePolicy.reusable(tag,hash,tag,hash,true));
        check(!ReleasePolicy.reusable(tag,hash,null,hash,true));
        check(!ReleasePolicy.reusable(tag,hash,tag,"changed",true));
        check(!ReleasePolicy.reusable(tag,hash,tag,hash,false));
        String[] keys={"owner"};
        for(int i=0;i<8;i++){
            boolean ok=ReleasePolicy.matches(hash,i==1?"corrupt":hash,2,i==2?2:3,"a",i==3?"b":"a",tag,
                i==4?"0.1.0":"0.1.0-beta.10",i==5?null:keys,i==6?new String[]{"other"}:i==7?null:keys);
            check(ok==(i==0));
        }
        System.out.println("PASS update policy: tags, origins, channels, checksum, package, version and signer");
    }
}
