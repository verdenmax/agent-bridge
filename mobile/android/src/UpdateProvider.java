package app.agentbridge;

import android.content.*;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;

/** Non-exported. A grant names exactly one immutable APK, never the cache directory. */
public final class UpdateProvider extends ContentProvider {
    static final String MIME="application/vnd.android.package-archive";
    static File file(Context ctx,String digest){return new File(ctx.getCacheDir(),digest+".apk");}
    static Uri uri(Context ctx,String digest){return Uri.parse("content://"+ctx.getPackageName()+".updates/"+digest+".apk");}
    private File resolve(Uri u){
        Context c=getContext();
        String name=u.getLastPathSegment();
        if(name==null||!name.matches("[a-f0-9]{64}\\.apk"))throw new SecurityException();
        String digest=name.substring(0,64);
        if(!uri(c,digest).equals(u))throw new SecurityException();
        return file(c,digest);
    }
    @Override public boolean onCreate(){return true;}
    @Override public String getType(Uri u){resolve(u);return MIME;}
    @Override public ParcelFileDescriptor openFile(Uri u,String mode)throws FileNotFoundException{
        if(!"r".equals(mode))throw new FileNotFoundException();
        return ParcelFileDescriptor.open(resolve(u),ParcelFileDescriptor.MODE_READ_ONLY);
    }
    @Override public Cursor query(Uri u,String[] projection,String selection,String[] args,String order){
        File apk=resolve(u);
        String[] cols=projection!=null?projection:new String[]{OpenableColumns.DISPLAY_NAME,OpenableColumns.SIZE};
        MatrixCursor result=new MatrixCursor(cols);
        MatrixCursor.RowBuilder row=result.newRow();
        for(String col:cols){
            if(OpenableColumns.DISPLAY_NAME.equals(col))row.add("AgentBridge.apk");
            else if(OpenableColumns.SIZE.equals(col))row.add(apk.length());
            else row.add(null);
        }
        return result;
    }
    @Override public Uri insert(Uri u,ContentValues v){throw new UnsupportedOperationException();}
    @Override public int update(Uri u,ContentValues v,String s,String[] a){throw new UnsupportedOperationException();}
    @Override public int delete(Uri u,String s,String[] a){throw new UnsupportedOperationException();}
}
