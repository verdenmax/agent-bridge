// Guide: docs/components/clients.md
package app.agentbridge;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashSet;
import org.json.JSONArray;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

// Called on the serial local-state executor. The bridge accepts no paths.
final class HistoryCache {
    private static final String ALIAS="bridge.history.v1";
    private static final int LIMIT=300*1024, SLOTS=48;
    private static SecretKey key() throws Exception {
        KeyStore keys=KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        SecretKey key=(SecretKey)keys.getKey(ALIAS,null);
        if(key!=null)return key;
        KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
            KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
    static Object perform(File root,JSONObject request) throws Exception {
        String peer=request.getString("peer"),op=request.getString("op");
        if(!peer.matches("[a-f0-9]{64}"))throw new IOException();
        boolean files="fileCache".equals(request.optString("action"));
        String prefix=(files?"files-1-":"history-1-")+peer+"-";
        if(files&&(op.equals("prune")||op.equals("clear"))){
            HashSet<String> keep=new HashSet<>();
            if(op.equals("prune")){
                JSONArray tokens=request.getJSONArray("keep");
                keep.add("-1");
                for(int i=0;i<tokens.length();i++)keep.add(tokens.getString(i));
            }
            File[] entries=root.listFiles((dir,name)->name.startsWith(prefix));
            if(entries==null)throw new IOException();
            for(File item:entries){
                String name=item.getName().substring(prefix.length());
                String id=name.length()>32?name.substring(0,32):name;
                if(name.endsWith(".tmp")||!keep.contains(id))Files.deleteIfExists(item.toPath());
            }
            return true;
        }
        if(op.equals("clear")){
            for(int i=-1;i<SLOTS;i++){
                Files.deleteIfExists(new File(root,prefix+i).toPath());
                Files.deleteIfExists(new File(root,prefix+i+".tmp").toPath());
            }
            return true;
        }
        int slot=request.getInt("slot");
        boolean part=files&&slot>=0;
        if(slot < -1 || slot>=(files?342:SLOTS))throw new IOException();
        String token=part?request.getString("token"):"";
        if(part&&!token.matches("[a-f0-9]{32}"))throw new IOException();
        File file=new File(root,prefix+(part?token+"-":"")+slot);
        byte[] label=file.getName().getBytes(StandardCharsets.UTF_8);
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        if(op.equals("read")){
            if(Files.notExists(file.toPath()))return JSONObject.NULL;
            if(file.length()>LIMIT+28||file.length()<28)throw new IOException();
            byte[] data=Files.readAllBytes(file.toPath());
            cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,data,0,12));
            cipher.updateAAD(label);
            byte[] plain=cipher.doFinal(data,12,data.length-12);
            return part?Base64.getEncoder().encodeToString(plain):new String(plain,StandardCharsets.UTF_8);
        }
        if(!op.equals("write"))throw new IOException();
        String raw=request.getString("data");
        byte[] value=part?Base64.getDecoder().decode(raw):raw.getBytes(StandardCharsets.UTF_8);
        if(value.length>(part?192*1024:LIMIT))throw new IOException();
        cipher.init(Cipher.ENCRYPT_MODE,key());
        cipher.updateAAD(label);
        byte[] iv=cipher.getIV(),sealed=cipher.doFinal(value);
        if(iv.length!=12)throw new IOException();
        byte[] data=Arrays.copyOf(iv,iv.length+sealed.length);
        System.arraycopy(sealed,0,data,iv.length,sealed.length);
        MainActivity.save(file,data);
        return true;
    }
}
