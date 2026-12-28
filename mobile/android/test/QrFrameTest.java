//! Guide: docs/testing.md
package app.agentbridge;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import java.util.Arrays;

public final class QrFrameTest {
    public static void main(String[] args)throws Exception{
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
        System.out.println("PASS QR guide and dense rotated code");
    }
}
