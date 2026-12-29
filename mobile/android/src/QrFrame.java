//! Guide: docs/components/clients.md
package app.agentbridge;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.ResultPoint;
import com.google.zxing.ResultPointCallback;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.util.Collections;

/** Centered square in the unrotated camera buffer. Never scan outside the guide. */
final class QrFrame {
    private static final class Candidate implements ResultPointCallback {
        boolean seen;
        @Override public void foundPossibleResultPoint(ResultPoint point){seen=true;}
    }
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
            BinaryBitmap bitmap=new BinaryBitmap(new HybridBinarizer(crop));
            QRCodeReader reader=new QRCodeReader();
            Candidate candidate=new Candidate();
            try{
                return reader.decode(bitmap,Collections.singletonMap(
                    DecodeHintType.NEED_RESULT_POINT_CALLBACK,candidate)).getText();
            }catch(ReaderException missed){
                if(!candidate.seen)return null;
                // Search from the other edge, reusing the cropped binary matrix.
                // Never rotate the camera buffer or retry an empty view.
                bitmap.getBlackMatrix().rotate180();
                return reader.decode(bitmap,Collections.singletonMap(DecodeHintType.TRY_HARDER,true)).getText();
            }
        }catch(ReaderException|RuntimeException ignored){return null;}
    }
}
