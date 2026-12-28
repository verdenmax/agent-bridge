//! Guide: docs/components/clients.md
package app.agentbridge;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.graphics.*;
import android.graphics.pdf.PdfDocument;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.text.StaticLayout;
import android.text.TextPaint;
import java.io.*;
import java.util.UUID;

/** Only short-lived, read-only exports. No caller-supplied file paths or names. */
public final class MessageProvider extends ContentProvider {
    private static final long LIFETIME=60*60*1000L;
    private static File folder(Context c){return new File(c.getCacheDir(),"shared-messages");}
    private static Uri uri(Context c,String name){
        return new Uri.Builder().scheme("content").authority(c.getPackageName()+".messages").appendPath(name).build();
    }
    private static boolean expired(File file){return System.currentTimeMillis()-file.lastModified()>=LIFETIME;}
    private static void clean(Context context){
        File[] files=folder(context).listFiles();
        if(files!=null)for(File f:files)if(expired(f))f.delete();
    }
    private static File newFile(Context context,String suffix)throws IOException{
        File dir=folder(context);
        // A replacement can create the cache while a cancelled render winds down.
        if(!dir.mkdir()&&!dir.isDirectory())throw new IOException();
        clean(context);
        return new File(dir,UUID.randomUUID()+suffix);
    }
    static File document(Context context,MainActivity.DocumentTransfer document)throws IOException{
        File file=newFile(context,".bin");
        try(OutputStream out=new BufferedOutputStream(new FileOutputStream(file))){
            document.writeTo(out);
        }catch(IOException|RuntimeException|OutOfMemoryError e){file.delete();throw e;}
        return file;
    }
    static File clipboardImage(Context context,MainActivity.DocumentTransfer image)throws IOException{
        File file=newFile(context,".png");
        try{
            try(OutputStream out=new BufferedOutputStream(new FileOutputStream(file))){image.writeTo(out);}
            BitmapFactory.Options options=new BitmapFactory.Options();
            options.inJustDecodeBounds=true;
            BitmapFactory.decodeFile(file.getAbsolutePath(),options);
            if(!"image/png".equals(options.outMimeType)||options.outWidth<1||options.outHeight<1||
                    (long)options.outWidth*options.outHeight>16777216)throw new IOException();
            return file;
        }catch(IOException|RuntimeException|OutOfMemoryError e){file.delete();throw e;}
    }
    static File render(Context context,String text,boolean pdf)throws IOException{
        File file=newFile(context,pdf?".pdf":".png");
        try(OutputStream out=new BufferedOutputStream(new FileOutputStream(file))){
            if(pdf)drawPdf(out,text);else drawImage(out,text);
        }catch(IOException|RuntimeException|OutOfMemoryError e){
            file.delete();throw e;
        }
        return file;
    }
    static Uri publish(Context context,File file){
        new Handler(Looper.getMainLooper()).postDelayed(file::delete,LIFETIME);
        return uri(context,file.getName());
    }
    private static StaticLayout layout(String text,int width,int size){
        TextPaint pen=new TextPaint(Paint.ANTI_ALIAS_FLAG);
        pen.setColor(0xff202124);pen.setTextSize(size);
        return StaticLayout.Builder.obtain(text,0,text.length(),pen,width)
            .setLineSpacing(0,1.25f).setIncludePad(true).build();
    }
    private static void drawImage(OutputStream out,String text)throws IOException{
        StaticLayout body=layout(text,984,30);
        if(body.getHeight()>7800)throw new IllegalArgumentException("IMAGE_TOO_LONG");
        Bitmap image=Bitmap.createBitmap(1080,body.getHeight()+96,Bitmap.Config.ARGB_8888);
        try{
            Canvas canvas=new Canvas(image);
            canvas.drawColor(Color.WHITE);canvas.translate(48,48);body.draw(canvas);
            if(!image.compress(Bitmap.CompressFormat.PNG,100,out))throw new IOException();
        }finally{image.recycle();}
    }
    private static void drawPdf(OutputStream out,String text)throws IOException{
        StaticLayout body=layout(text,523,14);
        PdfDocument doc=new PdfDocument();
        try{
            int number=0,line=0;
            while(line<body.getLineCount()){
                if(number>=250)throw new IllegalArgumentException("DOCUMENT_TOO_LONG");
                int top=body.getLineTop(line),next=line+1;
                while(next<body.getLineCount()&&body.getLineBottom(next)-top<=770)next++;
                PdfDocument.Page page=doc.startPage(new PdfDocument.PageInfo.Builder(595,842,++number).create());
                try{
                    Canvas canvas=page.getCanvas();
                    canvas.translate(36,36-top);
                    canvas.clipRect(0,top,523,body.getLineBottom(next-1));
                    body.draw(canvas);
                }finally{doc.finishPage(page);}
                line=next;
            }
            doc.writeTo(out);
        }finally{doc.close();}
    }

    @Override public boolean onCreate(){return true;}
    private File resolve(Uri u){
        String name=u.getLastPathSegment();
        if(name==null||!name.matches("[0-9a-f-]{36}\\.(png|pdf|bin)")||!uri(getContext(),name).equals(u.buildUpon().clearQuery().build()))
            throw new SecurityException();
        File file=new File(folder(getContext()),name);
        if(!file.isFile()||expired(file))throw new SecurityException();
        return file;
    }
    private static String displayName(Uri u,File file){
        if(file.getName().endsWith(".bin")){
            String label=u.getQueryParameter("name");
            if(label==null||label.isEmpty()||label.equals(".")||label.equals("..")||label.contains("/")||label.contains("\\")||label.indexOf(0)>=0)return "File.bin";
            return label;
        }
        return file.getName().endsWith(".pdf")?"Message.pdf":"Message.png";
    }
    @Override public String getType(Uri u){
        String label=displayName(u,resolve(u));
        int dot=label.lastIndexOf('.');
        String type=dot<0?null:android.webkit.MimeTypeMap.getSingleton()
            .getMimeTypeFromExtension(label.substring(dot+1).toLowerCase(java.util.Locale.ROOT));
        return type!=null?type:"application/octet-stream";
    }
    @Override public ParcelFileDescriptor openFile(Uri u,String mode)throws FileNotFoundException{
        if(!"r".equals(mode))throw new FileNotFoundException();
        return ParcelFileDescriptor.open(resolve(u),ParcelFileDescriptor.MODE_READ_ONLY);
    }
    @Override public Cursor query(Uri u,String[] projection,String selection,String[] args,String order){
        File file=resolve(u);
        String[] names=projection!=null?projection:new String[]{OpenableColumns.DISPLAY_NAME,OpenableColumns.SIZE};
        MatrixCursor result=new MatrixCursor(names);
        MatrixCursor.RowBuilder row=result.newRow();
        for(String column:names){
            if(OpenableColumns.DISPLAY_NAME.equals(column))row.add(displayName(u,file));
            else if(OpenableColumns.SIZE.equals(column))row.add(file.length());
            else row.add(null);
        }
        return result;
    }
    @Override public Uri insert(Uri u,ContentValues v){throw new UnsupportedOperationException();}
    @Override public int update(Uri u,ContentValues v,String s,String[] a){throw new UnsupportedOperationException();}
    @Override public int delete(Uri u,String s,String[] a){throw new UnsupportedOperationException();}
}
