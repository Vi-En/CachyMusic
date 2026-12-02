package org.cachymusic.app;

import android.content.ContentResolver;
import android.content.Context;
import android.net.Uri;
import androidx.documentfile.provider.DocumentFile;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashSet;
import java.util.Set;
import java.util.function.BooleanSupplier;

/** SAF authority comes only from the native folder picker, not a WebView path. */
final class AndroidSoulseekShareSource {
    static SoulseekShareCatalog scan(Context context,Uri tree,BooleanSupplier current)throws IOException{
        final Context app=context.getApplicationContext();final ContentResolver resolver=app.getContentResolver();
        if(!"content".equals(tree.getScheme())||resolver.getPersistedUriPermissions().stream().noneMatch(p->p.isReadPermission()&&tree.equals(p.getUri())))throw new IOException("Folder permission unavailable");
        DocumentFile root=DocumentFile.fromTreeUri(app,tree);if(root==null||!root.isDirectory()||!root.canRead())throw new IOException("Folder unavailable");
        SoulseekShareCatalog.Builder builder=new SoulseekShareCatalog.Builder();Set<Uri> visited=new HashSet<>();int[] count={0};
        walk(root,"Music",0,builder,visited,count,current,resolver,app);
        if(!current.getAsBoolean())throw new IOException("Folder selection superseded");
        return builder.build(root.getName()==null?"Selected music folder":root.getName());
    }
    private static void walk(DocumentFile folder,String virtual,int depth,SoulseekShareCatalog.Builder builder,Set<Uri> visited,int[] count,BooleanSupplier current,ContentResolver resolver,Context app)throws IOException{
        if(!current.getAsBoolean())throw new IOException("Folder selection superseded");
        if(depth>24||builder.full()||count[0]>=50000||!visited.add(folder.getUri()))return;
        for(DocumentFile child:folder.listFiles()){
            if(!current.getAsBoolean())throw new IOException("Folder selection superseded");
            if(++count[0]>50000||builder.full())return;
            String name=child.getName();if(!SoulseekShareCatalog.safeName(name))continue;
            if(child.isDirectory()){if((virtual+"\\"+name).length()<400)walk(child,virtual+"\\"+name,depth+1,builder,visited,count,current,resolver,app);continue;}
            if(!child.isFile()||!SoulseekShareCatalog.audio(name))continue;
            long size=child.length(),modified=child.lastModified();Uri uri=child.getUri();
            builder.add(virtual,name,size,()->{
                DocumentFile entry=DocumentFile.fromSingleUri(app,uri);if(entry==null||!entry.exists()||entry.length()!=size||entry.lastModified()!=modified||!name.equals(entry.getName()))throw new IOException("Shared file changed; reselect folder");
                InputStream input=resolver.openInputStream(uri);if(input==null)throw new IOException("Shared file unavailable");return input;
            });
        }
    }
}
