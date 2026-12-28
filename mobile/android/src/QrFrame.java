//! Guide: docs/components/clients.md
package app.agentbridge;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;

/** Centered square in the unrotated camera buffer. Never scan outside the guide. */
final class QrFrame {
    // The system camera privacy switch can supply black frames despite a grant.
    static boolean dark(byte[] frame,int pixels){
        for(int i=0;i<pixels;i+=Math.max(1,pixels/512))if((frame[i]&255)>24)return false;
        return true;
    }
    static String read(byte[] nv21,int width,int height,int side){
        if(side<=0||side>width||side>height)return null;
        try{
            PlanarYUVLuminanceSource crop=new PlanarYUVLuminanceSource(nv21,width,height,
                (width-side)/2,(height-side)/2,side,side,false);
            return new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(crop))).getText();
        }catch(ReaderException|RuntimeException ignored){return null;}
    }
}
