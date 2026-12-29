//! Guide: docs/testing.md
package app.agentbridge;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.EncodeHintType;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel;
import java.util.Arrays;
import java.util.Collections;

public final class QrFrameTest {
    // Exercise both relay formats between sensor pixels. The dense v3 code
    // requires the extra sampling pass at this angle.
    private static void tiltedRelay(int length)throws Exception{
        char[] payload=new char[length];
        Arrays.fill(payload,'a');
        String ticket="test-"+new String(payload);
        BitMatrix code=new QRCodeWriter().encode(ticket,BarcodeFormat.QR_CODE,1,1,
            Collections.singletonMap(EncodeHintType.ERROR_CORRECTION,ErrorCorrectionLevel.M));
        int side=600,n=code.getWidth();
        byte[] frame=new byte[side*side];
        Arrays.fill(frame,(byte)235);
        double angle=Math.toRadians(1),c=Math.cos(angle)*n/410,s=Math.sin(angle)*n/410;
        for(int y=0;y<side;y++)for(int x=0;x<side;x++){
            int u=(int)(n*.5+(x-side/2)*c+(y-side/2)*s);
            int v=(int)(n*.5+(y-side/2)*c-(x-side/2)*s);
            if(u>=0&&v>=0&&u<n&&v<n&&code.get(u,v))frame[y*side+x]=16;
        }
        byte[] before=frame.clone();
        if(!ticket.equals(QrFrame.read(frame,side,side,side)))throw new AssertionError("tilted relay QR");
        if(!Arrays.equals(frame,before))throw new AssertionError("modified driver buffer");
    }
    private static void progress(){
        ScanCamera.Progress frames=new ScanCamera.Progress();
        frames.reset(0);
        if(frames.received(100))throw new AssertionError("decoded before preview");
        frames.displayed(200);
        if(!frames.received(300)||frames.remaining(5000)!=200)
            throw new AssertionError("healthy streams");
        if(!frames.received(5199)||frames.received(5200))
            throw new AssertionError("frozen preview accepted a QR");
        frames.displayed(5300);
        if(frames.remaining(5300)>0)throw new AssertionError("late display revived stalled preview");

        frames.reset(6000);
        if(frames.received(6100))throw new AssertionError("reused display after restart");
        frames.displayed(6200);
        frames.displayed(11000);
        if(frames.remaining(11100)>0||frames.received(11101))
            throw new AssertionError("display hid stalled decoder");
        // Hardware warm-up and the first frame took most of the initial
        // budget. Give decoding time without reviving a stalled display.
        frames.reset(7200);
        frames.displayed(8000);
        frames.decoding(11000);
        frames.displayed(12100);
        if(!frames.received(14500))throw new AssertionError("cold decoder");
        frames.decoding(18000);
        if(frames.received(18001))throw new AssertionError("late frame");
        frames.reset(12000);
        for(int now=16000;now<120000;now+=4000){
            frames.displayed(now);
            if(!frames.received(now))throw new AssertionError("slow camera timed out");
        }
    }
    public static void main(String[] args)throws Exception{
        progress();
        tiltedRelay(970);
        tiltedRelay(435);
        int w=1920,h=1080,side=600;
        byte[] frame=new byte[w*h*3/2];
        if(!QrFrame.dark(frame,w*h))throw new AssertionError("black preview");
        Arrays.fill(frame,(byte)235);
        if(QrFrame.dark(frame,w*h))throw new AssertionError("lit preview");
        char[] sample=new char[780];
        Arrays.fill(sample,'a');
        String ticket="pairing-"+new String(sample);
        BitMatrix code=new QRCodeWriter().encode(ticket,BarcodeFormat.QR_CODE,side,side);
        // The first copy sits just outside the guide. The second is centered
        // and rotated, as seen on a phone held in portrait.
        for(int left:new int[]{0,(w-side)/2}){
            for(int y=0;y<side;y++)for(int x=0;x<side;x++)
                if(code.get(y,side-x-1))frame[((h-side)/2+y)*w+left+x]=16;
            String value=QrFrame.read(frame,w,h,side);
            if(left==0?value!=null:!ticket.equals(value))throw new AssertionError("wrong scan region");
        }
        System.out.println("PASS QR guide, dense rotated code and preview timeouts");
    }
}
