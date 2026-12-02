package org.cachymusic.app;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.zip.DeflaterOutputStream;

/** Immutable, explicitly authorized, audio-only index. Real paths/URIs never enter the wire format. */
final class SoulseekShareCatalog {
    static final int MAX_FILES=10000, MAX_PATH_BYTES=512;
    private static final Set<String> AUDIO=new HashSet<>(Arrays.asList("mp3","flac","wav","wave","ogg","oga","opus","m4a","aac","alac","aiff","aif","wma","ape","wv","dsf","dff"));
    interface Opener { InputStream open() throws IOException; }
    static final class Entry {
        final String path,folder,name; final long size; final Opener opener;
        Entry(String path,long size,Opener opener){this.path=path;this.size=size;this.opener=opener;int split=path.lastIndexOf('\\');folder=path.substring(0,split);name=path.substring(split+1);}
    }
    static boolean safeName(String name){return name!=null&&!name.isEmpty()&&!name.startsWith(".")&&!name.matches(".*[\\\\/\\p{Cntrl}].*");}
    static boolean audio(String name){int dot=name.lastIndexOf('.');return dot>0&&AUDIO.contains(name.substring(dot+1).toLowerCase(Locale.ROOT));}
    static final class Builder {
        private final Map<String,Entry> entries=new LinkedHashMap<>();
        boolean full(){return entries.size()>=MAX_FILES;}
        void add(String folder,String name,long size,Opener opener){
            if(full()||!safeName(name)||!audio(name)||size<=0||opener==null)return;
            String path=folder+"\\"+name;
            if(!folder.equals("Music")&&!folder.startsWith("Music\\"))return;
            for(String part:path.split("\\\\",-1))if(!safeName(part))return;
            if(path.getBytes(StandardCharsets.UTF_8).length>MAX_PATH_BYTES)return;
            entries.putIfAbsent(path,new Entry(path,size,opener));
        }
        SoulseekShareCatalog build(String label)throws IOException{return new SoulseekShareCatalog(label,entries);}
    }
    final String label; final Map<String,Entry> entries; final Map<String,List<Entry>> folders; final byte[] browse;
    private SoulseekShareCatalog(String label,Map<String,Entry> source)throws IOException{
        this.label=label;entries=Collections.unmodifiableMap(new LinkedHashMap<>(source));
        Map<String,List<Entry>> grouped=new LinkedHashMap<>();for(Entry e:entries.values())grouped.computeIfAbsent(e.folder,k->new ArrayList<>()).add(e);
        folders=Collections.unmodifiableMap(grouped);Wire w=new Wire();writeFolders(w,folders.keySet());w.i(0);w.i(0);browse=w.compressed(5);
    }
    private void writeFolders(Wire w,Collection<String> selected){w.i(selected.size());for(String folder:selected){w.s(folder);List<Entry> files=folders.get(folder);w.i(files.size());for(Entry e:files)writeFile(w,e,false);}}
    byte[] folder(int token,String requested)throws IOException{
        List<String> match=new ArrayList<>();for(String f:folders.keySet())if(f.equals(requested)||f.startsWith(requested+"\\"))match.add(f);
        Wire w=new Wire();w.i(token);w.s(requested);writeFolders(w,match);return w.compressed(37);
    }
    byte[] search(String username,int token,String query,boolean free,int queued)throws IOException{
        if(query==null||query.length()>512)return null;
        List<String> positive=new ArrayList<>(),negative=new ArrayList<>();for(String term:query.toLowerCase(Locale.ROOT).trim().split("\\s+")){if(term.startsWith("-")&&term.length()>1)negative.add(term.substring(1));else if(term.length()>0)positive.add(term.replace("*",""));}
        if(positive.isEmpty()||positive.stream().allMatch(String::isEmpty))return null;
        List<Entry> matches=new ArrayList<>();outer:for(Entry e:entries.values()){String name=e.path.toLowerCase(Locale.ROOT);for(String term:positive)if(!name.contains(term))continue outer;for(String term:negative)if(name.contains(term))continue outer;matches.add(e);if(matches.size()==100)break;}
        if(matches.isEmpty())return null;Wire w=new Wire();w.s(username);w.i(token);w.i(matches.size());for(Entry e:matches)writeFile(w,e,true);w.b(free?1:0);w.i(0);w.i(queued);w.i(0);w.i(0);return w.compressed(9);
    }
    private static void writeFile(Wire w,Entry e,boolean full){w.b(1);w.s(full?e.path:e.name);w.l(e.size);w.s("");w.i(0);}
    static void copy(Entry entry,long offset,OutputStream output,java.util.function.BooleanSupplier allowed,Runnable progress)throws IOException{
        if(offset<0||offset>entry.size)throw new IOException("Invalid upload offset");
        try(InputStream input=entry.opener.open()){
            if(input==null)throw new IOException("Shared file unavailable");
            long skip=offset;while(skip>0){if(!allowed.getAsBoolean())throw new IOException("Share revoked");long n=input.skip(skip);if(n<=0){if(input.read()<0)throw new EOFException();n=1;}skip-=n;progress.run();}
            byte[] bytes=new byte[65536];long left=entry.size-offset;
            while(left>0){if(!allowed.getAsBoolean())throw new IOException("Share revoked");int n=input.read(bytes,0,(int)Math.min(bytes.length,left));if(n<=0)throw new EOFException("Shared file changed");if(!allowed.getAsBoolean())throw new IOException("Share revoked");output.write(bytes,0,n);left-=n;progress.run();}
            output.flush();
        }
    }
    static final class Wire {
        final ByteArrayOutputStream out=new ByteArrayOutputStream();
        Wire b(int v){out.write(v);return this;} Wire i(int v){for(int j=0;j<4;j++)b(v>>>(8*j));return this;} Wire l(long v){for(int j=0;j<8;j++)b((int)(v>>>(8*j)));return this;}
        Wire s(String str){byte[] raw=str.getBytes(StandardCharsets.UTF_8);i(raw.length);out.write(raw,0,raw.length);return this;} byte[] bytes(){return out.toByteArray();}
        byte[] compressed(int code)throws IOException{ByteArrayOutputStream result=new ByteArrayOutputStream();byte[] header=new Wire().i(code).bytes();result.write(header);try(DeflaterOutputStream z=new DeflaterOutputStream(result)){out.writeTo(z);}return result.toByteArray();}
    }
}
