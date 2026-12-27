package app.agentbridge;

import java.io.IOException;
import java.io.OutputStream;

// Verify every output byte without allocating a second copy of the document.
public final class DocumentTransferTest extends OutputStream {
    private int written;
    private static byte sample(int i){return (byte)(i+i/32768);}
    @Override public void write(int b){
        if((byte)b!=sample(written))throw new AssertionError("wrong byte at "+written);
        written++;
    }
    private static void check(int size,int step)throws IOException{
        MainActivity.DocumentTransfer file=new MainActivity.DocumentTransfer("save","test.bin");
        for(int off=0;off<size;off+=step){
            byte[] part=new byte[Math.min(step,size-off)];
            for(int i=0;i<part.length;i++)part[i]=sample(off+i);
            file.append(part);
        }
        file.append(new byte[0]);
        DocumentTransferTest out=new DocumentTransferTest();
        file.writeTo(out);
        if(out.written!=size||file.size!=size||file.blocks.size()!=(size+32767)/32768)
            throw new AssertionError("wrong document size or block count");
    }
    public static void main(String[] args)throws IOException{
        check(0,1);check(32769,1);check(65537,32767);check(32*1024*1024,32768);
        System.out.println("PASS document export bytes and block count");
    }
}
