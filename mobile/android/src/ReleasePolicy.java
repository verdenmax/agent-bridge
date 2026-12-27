package app.agentbridge;

import java.net.URL;
import java.util.Arrays;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

// Pure validation rules, also run on the host JVM in the Android build.
final class ReleasePolicy {
    static final String ROOT="https://github.com/verdenmax/agent-bridge/releases";
    private static final String PART="(0|[1-9][0-9]{0,5})";
    private static final Pattern TAG=Pattern.compile("v"+PART+"\\."+PART+"\\."+PART+"(?:-beta\\."+PART+")?");
    static boolean newer(String tag,String installed){
        Matcher a=TAG.matcher(tag),b=TAG.matcher(installed);
        if(!a.matches()||!b.matches())return false;
        for(int i=1;i<=4;i++){
            int x=number(a.group(i)),y=number(b.group(i));
            if(x!=y)return x>y;
        }
        return false;
    }
    private static int number(String n){return n==null?1000000:Integer.parseInt(n);}
    static boolean trusted(URL url){
        String host=url.getHost();
        return "https".equals(url.getProtocol())&&url.getUserInfo()==null&&url.getPort()==-1&&
            (host.equals("github.com")||host.equals("release-assets.githubusercontent.com")||
             host.equals("objects.githubusercontent.com"));
    }
    static String asset(String id){
        if(id.equals("app.agentbridge"))return "AgentBridge-Android.apk";
        if(id.equals("app.agentbridge.preview"))return "AgentBridge-Android-Preview.apk";
        throw new IllegalArgumentException();
    }
    static String checksum(String sums,String name){
        Pattern line=Pattern.compile("([0-9a-fA-F]{64}) [ *]"+Pattern.quote(name));
        String found=null;
        for(String s:sums.split("\\r?\\n")){
            Matcher m=line.matcher(s);
            if(!m.matches())continue;
            if(found!=null)throw new IllegalArgumentException();
            found=m.group(1).toLowerCase(Locale.ROOT);
        }
        return found;
    }
    // An APK on disk is insufficient. The same live updater must have verified
    // this release, checksum, package, version and signing identity.
    static boolean reusable(String tag,String checksum,String verifiedTag,String verifiedChecksum,boolean present){
        return present&&tag.equals(verifiedTag)&&checksum.equals(verifiedChecksum);
    }
    static boolean matches(String expected,String actual,long installed,long candidate,
                           String currentId,String nextId,String tag,String version,
                           Object[] trusted,Object[] signers){
        return expected!=null&&expected.equals(actual)&&installed<candidate&&currentId.equals(nextId)
            &&tag.equals("v"+version)&&trusted!=null&&trusted.length>0&&Arrays.equals(trusted,signers);
    }
}
