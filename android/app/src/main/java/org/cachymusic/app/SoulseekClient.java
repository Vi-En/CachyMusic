package org.cachymusic.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.media.MediaScannerConnection;
import android.os.Environment;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.security.SecureRandom;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.Inflater;

/**
 * CachyMusic Embedded Native Soulseek Client for Android
 * Provides 100% standalone, zero-dependency peer-to-peer Soulseek connectivity:
 * - Direct connection to official Soulseek network (server.slsknet.org:2242)
 * - Distributed peer search querying & live Zlib-decompressed peer response streaming
 * - Direct & firewalled peer file downloads streaming straight to device storage
 * - Automatic Android MediaStore indexing so downloaded tracks appear instantly in the library
 */
public class SoulseekClient {
    private static final String TAG = "CachyMusic_Soulseek";
    private static final String PREFS_NAME = "cachymusic_slsk_prefs";
    private static final String SLSK_SERVER_HOST = "server.slsknet.org";
    private static final int SLSK_SERVER_PORT = 2242;
    private static final int MAX_RESULTS_PER_SEARCH = 1500;
    private static final long SEARCH_WINDOW_MS = 12000;
    private static final Set<String> AUDIO_EXTENSIONS = new HashSet<>(Arrays.asList(
            "mp3", "flac", "wav", "ogg", "oga", "opus", "m4a", "aac",
            "alac", "aiff", "aif", "wma", "ape", "wv", "dsf", "dff"
    ));

    private static volatile SoulseekClient sInstance;

    private final Context mContext;
    private final SharedPreferences mPrefs;
    private final ThreadPoolExecutor mExecutor = new ThreadPoolExecutor(4, 24, 30L, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(64), new ThreadPoolExecutor.AbortPolicy());
    private final ThreadPoolExecutor mControlExecutor = new ThreadPoolExecutor(2, 4, 10L, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(4), new ThreadPoolExecutor.AbortPolicy());
    private volatile long mConnectionGeneration = 0;
    private CountDownLatch mPendingLoginLatch;
    private final InetSocketAddress mTestServerAddress;
    private final Set<Socket> mOutgoingSockets = ConcurrentHashMap.newKeySet();
    private final ThreadPoolExecutor mPeerPool;
    // Untrusted inbound peers must not allocate arbitrary threads or retain idle sockets.
    private final ThreadPoolExecutor mIncomingPool = new ThreadPoolExecutor(
            4, 16, 20L, TimeUnit.SECONDS, new java.util.concurrent.SynchronousQueue<>(),
            new ThreadPoolExecutor.AbortPolicy());
    private final Set<Socket> mIncomingSockets = ConcurrentHashMap.newKeySet();
    private final ScheduledExecutorService mScheduler = createScheduler();
    private static ScheduledExecutorService createScheduler(){java.util.concurrent.ScheduledThreadPoolExecutor e=new java.util.concurrent.ScheduledThreadPoolExecutor(1);e.setRemoveOnCancelPolicy(true);return e;}
    private final SecureRandom mRandom = new SecureRandom();

    // Connection state
    private volatile boolean mIsConnected = false;
    private volatile boolean mIsConnecting = false;
    private volatile String mLastError = null;
    private volatile String mCurrentUsername = "";
    private volatile String mCurrentPassword = "";

    // Server networking
    private Socket mServerSocket;
    private volatile OutputStream mServerOut;
    
    private final Object mServerWriteLock = new Object();

    // Local listening server socket for peer connections
    private ServerSocket mLocalListenServer;
    private int mLocalListenPort = 0;

    // Search state
    private final AtomicInteger mTokenGenerator = new AtomicInteger(1000 + (int)(System.currentTimeMillis() % 100000));
    private final ConcurrentHashMap<Integer, List<SlskResult>> mSearchResults = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<Integer, String> mSearchStates = new ConcurrentHashMap<>();

    // Peer connections & address resolution
    private final ConcurrentHashMap<String, PeerAddr> mPeerAddresses = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, PeerConnection> mActivePeers = new ConcurrentHashMap<>();
    // A firewall handshake carries only a token, not a username or stream type.
    // Correlate it with a bounded, single-use request belonging to this session.
    private static final long INDIRECT_TIMEOUT_MS = 20000;
    private final ConcurrentHashMap<String, IndirectPeer> mIndirectPeers = new ConcurrentHashMap<>();
    private static final class IndirectPeer {
        final String username;
        final long generation;
        final long deadline;
        IndirectPeer(String username, long generation) {
            this.username = username; this.generation = generation;
            this.deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(INDIRECT_TIMEOUT_MS);
        }
    }
    private synchronized boolean rememberIndirectPeer(String token, String username, long generation) {
        if (!mIsConnected || generation != mConnectionGeneration || !validPeerUsername(username)) return false;
        mIndirectPeers.entrySet().removeIf(e -> e.getValue().deadline <= System.nanoTime());
        return mIndirectPeers.size() < 128 && mIndirectPeers.putIfAbsent(token, new IndirectPeer(username, generation)) == null;
    }
    private synchronized IndirectPeer takeIndirectPeer(String token, long generation) {
        if (!mIsConnected || generation != mConnectionGeneration) return null;
        IndirectPeer peer = mIndirectPeers.get(token);
        if (peer == null || peer.generation != generation || !mIndirectPeers.remove(token, peer)) return null;
        return peer.deadline > System.nanoTime() ? peer : null;
    }

    // Transfers
    private final ConcurrentHashMap<String, DownloadTransfer> mTransfers = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, DownloadTransfer> mTransfersByToken = new ConcurrentHashMap<>();
    // One upload owner, a bounded FIFO, and no allocation of a full audio file.
    private volatile SoulseekShareCatalog mShare;
    private final Object mUploadLock=new Object();
    private final java.util.ArrayDeque<UploadJob> mUploadQueue=new java.util.ArrayDeque<>();
    private final ThreadPoolExecutor mUploadPool=new ThreadPoolExecutor(1,1,15,TimeUnit.SECONDS,new ArrayBlockingQueue<>(4),new ThreadPoolExecutor.AbortPolicy());
    private UploadJob mUpload;
    private final AtomicInteger mUploadCompleted=new AtomicInteger();
    private static final class UploadJob {
        final SoulseekShareCatalog catalog; final SoulseekShareCatalog.Entry entry; final String user; final int token; final long generation;
        volatile PeerConnection peer; volatile Socket socket; volatile String firewall; volatile long progress=System.nanoTime(); volatile boolean accepted,streaming;
        volatile java.util.concurrent.ScheduledFuture<?> watchdog;
        UploadJob(SoulseekShareCatalog c,SoulseekShareCatalog.Entry e,PeerConnection p,int t,long g){catalog=c;entry=e;peer=p;user=p.username;token=t;generation=g;}
    }
    private boolean ownsUpload(UploadJob job){synchronized(mUploadLock){return mUpload==job&&mShare==job.catalog&&mIsConnected&&mConnectionGeneration==job.generation;}}
    private int uploadCount(){synchronized(mUploadLock){return mUploadQueue.size()+(mUpload==null?0:1);}}
    private void cancelUploads(){synchronized(mUploadLock){UploadJob job=mUpload;mUpload=null;mUploadQueue.clear();if(job!=null){if(job.watchdog!=null)job.watchdog.cancel(false);try{if(job.socket!=null)job.socket.close();}catch(IOException ignored){}}}}
    void revokeShareLocal(){synchronized(mUploadLock){cancelUploads();mShare=null;}}
    synchronized void setShareCatalog(SoulseekShareCatalog catalog){synchronized(mUploadLock){cancelUploads();mShare=catalog;}if(mIsConnected)sendSharedFoldersFiles(catalog==null?0:catalog.folders.size(),catalog==null?0:catalog.entries.size());}
    private void rejectUpload(PeerConnection peer,String file,String reason){peer.send(new SoulseekShareCatalog.Wire().i(50).s(file).s(reason).bytes());}
    private void queueUpload(PeerConnection peer,String path){
        SoulseekShareCatalog catalog=mShare;SoulseekShareCatalog.Entry entry=catalog==null?null:catalog.entries.get(path);
        if(entry==null){rejectUpload(peer,path,"File not shared.");return;}
        int place=-1;
        synchronized(mUploadLock){
            if(mShare!=catalog||!mIsConnected)return;
            if(mUpload!=null&&mUpload.user.equals(peer.username)&&mUpload.entry.path.equals(path)){mUpload.peer=peer;place=0;}
            else {int i=1;for(UploadJob job:mUploadQueue){if(job.user.equals(peer.username)&&job.entry.path.equals(path)){job.peer=peer;place=i;break;}i++;}
                if(place<0&&mUploadQueue.size()<20){mUploadQueue.add(new UploadJob(catalog,entry,peer,mRandom.nextInt(),mConnectionGeneration));place=mUploadQueue.size();}}
        }
        if(place<0){rejectUpload(peer,path,"Queue full");return;}
        peer.send(new SoulseekShareCatalog.Wire().i(44).s(path).i(place).bytes());advanceUploads();
    }
    private void advanceUploads(){
        UploadJob job;synchronized(mUploadLock){if(mUpload!=null||!mIsConnected||mUploadQueue.isEmpty())return;mUpload=job=mUploadQueue.remove();}
        if(!ownsUpload(job)){finishUpload(job,false);return;}
        synchronized(mUploadLock){if(!ownsUpload(job))return;job.watchdog=mScheduler.scheduleAtFixedRate(()->{if(ownsUpload(job)&&System.nanoTime()-job.progress>TimeUnit.SECONDS.toNanos(40))finishUpload(job,false);},10,10,TimeUnit.SECONDS);}
        try{mUploadPool.execute(()->offerUpload(job));}catch(java.util.concurrent.RejectedExecutionException busy){finishUpload(job,false);}
    }
    private PeerAddr resolveUploadAddress(String user,long generation)throws InterruptedException{
        PeerAddr addr=mPeerAddresses.get(user);if(addr!=null&&System.currentTimeMillis()-addr.timestamp<300000)return addr;
        requestPeerAddress(user);long until=System.nanoTime()+TimeUnit.SECONDS.toNanos(3);
        synchronized(mPeerAddresses){while(generation==mConnectionGeneration&&(addr=mPeerAddresses.get(user))==null&&System.nanoTime()<until)mPeerAddresses.wait(150);}
        return mPeerAddresses.get(user);
    }
    private void offerUpload(UploadJob job){
        try{if(!ownsUpload(job))return;PeerConnection peer=mActivePeers.get(job.user);
            if(peer==null||peer.socket.isClosed()){PeerAddr addr=resolveUploadAddress(job.user,job.generation);if(!ownsUpload(job))return;if(addr!=null)peer=dialDirectPeerConnection(job.user,addr.host,addr.port);}
            if(peer==null||peer.socket.isClosed())throw new IOException("Peer unavailable");
            if(!ownsUpload(job))return;job.peer=peer;job.progress=System.nanoTime();if(!peer.send(new SoulseekShareCatalog.Wire().i(40).i(1).i(job.token).s(job.entry.path).l(job.entry.size).bytes()))throw new IOException("Offer failed");
        }catch(Exception failed){finishUpload(job,false);}
    }
    private void acceptUpload(PeerConnection peer,ByteBuffer buf){
        int token=buf.getInt();boolean accepted=buf.get()!=0;UploadJob job;
        synchronized(mUploadLock){job=mUpload;if(job==null||!job.user.equals(peer.username)||job.token!=token||job.accepted)return;job.accepted=accepted;job.progress=System.nanoTime();}
        if(!accepted){finishUpload(job,false);return;}
        try{mUploadPool.execute(()->dialUpload(job));}catch(java.util.concurrent.RejectedExecutionException busy){finishUpload(job,false);}
    }
    private void dialUpload(UploadJob job){
        Socket socket=null;try{if(!ownsUpload(job))return;PeerAddr addr=resolveUploadAddress(job.user,job.generation);
            if(!ownsUpload(job))return;if(addr!=null){try{socket=openOutgoingSocket(job.generation);synchronized(mUploadLock){if(!ownsUpload(job))throw new IOException("Revoked");job.socket=socket;}socket.connect(PeerAddressPolicy.endpoint(addr.host,addr.port),4500);}catch(IOException fail){if(socket!=null){mOutgoingSockets.remove(socket);try{socket.close();}catch(IOException ignored){}}socket=null;}}
            if(socket==null){if(!ownsUpload(job))return;byte[] random=new byte[4];mRandom.nextBytes(random);String token=bytesToHex(random);synchronized(mUploadLock){if(!ownsUpload(job))return;job.firewall=token;job.socket=null;job.progress=System.nanoTime();}if(!sendServerConnectToPeer(job.user,token,"F",job.generation))throw new IOException("Indirect file request failed");return;}
            byte[] init=new SoulseekShareCatalog.Wire().b(1).s(mCurrentUsername).s("F").i(0).bytes();OutputStream out=socket.getOutputStream();out.write(new SoulseekShareCatalog.Wire().i(init.length).bytes());out.write(init);out.flush();streamUpload(job,socket);
        }catch(Exception failed){finishUpload(job,false);}finally{if(socket!=null){mOutgoingSockets.remove(socket);try{socket.close();}catch(IOException ignored){}}}
    }
    private boolean takeUploadFirewall(Socket socket,String token,long generation){
        UploadJob job;synchronized(mUploadLock){job=mUpload;if(job==null||job.generation!=generation||!job.accepted||job.streaming||!token.equals(job.firewall)||!ownsUpload(job))return false;job.firewall=null;job.socket=socket;}
        streamUpload(job,socket);return true;
    }
    private void streamUpload(UploadJob job,Socket socket){
        boolean ok=false;try{synchronized(mUploadLock){if(!ownsUpload(job)||job.streaming)throw new IOException("Upload unavailable");job.streaming=true;job.socket=socket;job.progress=System.nanoTime();}
            socket.setSoTimeout(30000);OutputStream out=socket.getOutputStream();out.write(new SoulseekShareCatalog.Wire().i(job.token).bytes());out.flush();byte[] offset=new byte[8];if(readExact(socket.getInputStream(),offset)!=8)throw new IOException("Missing resume offset");long start=ByteBuffer.wrap(offset).order(ByteOrder.LITTLE_ENDIAN).getLong();
            SoulseekShareCatalog.copy(job.entry,start,out,()->ownsUpload(job),()->job.progress=System.nanoTime());ok=ownsUpload(job);
        }catch(Exception ignored){}finally{try{socket.close();}catch(IOException ignored){}finishUpload(job,ok);}
    }
    private void finishUpload(UploadJob job,boolean success){
        synchronized(mUploadLock){if(mUpload!=job)return;mUpload=null;if(job.watchdog!=null)job.watchdog.cancel(false);try{if(job.socket!=null)job.socket.close();}catch(IOException ignored){}if(success)mUploadCompleted.incrementAndGet();}
        advanceUploads();
    }
    private void answerShareSearch(String user,int token,String query,long generation){
        SoulseekShareCatalog catalog=mShare;if(catalog==null||catalog.entries.isEmpty()||!validPeerUsername(user)||user.equals(mCurrentUsername))return;
        // Bounded separate executor queue; a search flood cannot block server reader.
        try{mUploadPool.execute(()->{try{if(mShare!=catalog||generation!=mConnectionGeneration||!mIsConnected)return;byte[] response=catalog.search(mCurrentUsername,token,query,uploadCount()==0,uploadCount());if(response==null)return;
            PeerConnection peer=mActivePeers.get(user);if(peer==null||peer.socket.isClosed()){PeerAddr addr=resolveUploadAddress(user,generation);if(mShare!=catalog||generation!=mConnectionGeneration||!mIsConnected)return;if(addr!=null)peer=dialDirectPeerConnection(user,addr.host,addr.port);}if(peer!=null&&mShare==catalog&&generation==mConnectionGeneration&&mIsConnected)peer.send(response);
        }catch(Exception ignored){}});}catch(java.util.concurrent.RejectedExecutionException ignored){}
    }


    public static class PeerAddr {
        public final String host;
        public final int port;
        public final long timestamp;

        public PeerAddr(String host, int port) {
            this.host = host;
            this.port = port;
            this.timestamp = System.currentTimeMillis();
        }
    }

    public static class SlskResult {
        public String username;
        public String filePath;
        public String filename;
        public String extension;
        public long size;
        public boolean freeSlots;
        public int queuePosition;
        public int speed;
        public Integer bitrate;
        public String bitrateSource;
        public Integer duration;
        public Integer sampleRate;
        public Integer bitDepth;
        public String artistGuess;
        public String albumGuess;
        public boolean isLossless;
        public boolean isHighBitrate;
    }

    public static class DownloadTransfer {
        public String id;
        public String username;
        public String virtualPath;
        public String filename;
        public long size;
        public volatile long bytesDownloaded;
        public volatile int speed;
        public volatile int progressPct;
        public volatile String status = "Queued"; // Queued, Connecting, Transferring, Paused, Finished, Error
        public volatile int queuePosition;
        public String localFilePath;
        public String partFilePath;
        public volatile String transferToken;
        public volatile boolean userCancelled = false;
        public volatile boolean userPaused = false;
        public volatile long attemptGeneration;
        long queueSentAttempt = -1;
        volatile long lastQueueReplyNanos;
        public volatile Socket fileSocket;
        public long startTime;
    }

    public static SoulseekClient getInstance(Context context) {
        if (sInstance == null) {
            synchronized (SoulseekClient.class) {
                if (sInstance == null) {
                    sInstance = new SoulseekClient(context.getApplicationContext());
                }
            }
        }
        return sInstance;
    }

    private SoulseekClient(Context context) { this(context,null); }

    // Package-private loopback injection for host-JVM protocol tests only; no bridge exposure.
    SoulseekClient(Context context, InetSocketAddress testAddress) {
        if(testAddress!=null&&(testAddress.isUnresolved()||!testAddress.getAddress().isLoopbackAddress()))throw new IllegalArgumentException("Test server must be loopback");
        mTestServerAddress=testAddress;
        mContext = context;
        mPrefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);

        mPeerPool = new ThreadPoolExecutor(
                16,
                32,
                30L,
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(256),
                new ThreadPoolExecutor.AbortPolicy()
        );
        mPeerPool.allowCoreThreadTimeOut(true);

        mCurrentUsername = mPrefs.getString("slsk_username", "");
        mCurrentPassword = "";
        mPrefs.edit().remove("slsk_password").apply();

        // Peer listener is started only by an explicit connection.

        // Server keepalive scheduled task
        mScheduler.scheduleAtFixedRate(() -> {
            if (mIsConnected) {
                sendSetStatus(2); // 2 = online
            }
        }, 30, 30, TimeUnit.SECONDS);
    }

    private static boolean usableDownloadDirectory(File directory) {
        return directory != null && (directory.isDirectory() || directory.mkdirs()) && directory.isDirectory() && directory.canWrite();
    }

    public String getDownloadsDir() {
        String saved = mPrefs.getString("slsk_downloads_dir", "");
        if (saved != null && !saved.trim().isEmpty()) {
            File f = new File(saved.trim());
            if (appDownloadDirectory(f) && usableDownloadDirectory(f)) return f.getAbsolutePath();
            // A previously saved folder can lose its scoped-storage grant. Use app storage instead.
            mPrefs.edit().remove("slsk_downloads_dir").apply();
        }
        // Scoped storage: public Music may exist but not be writable on API 29+.
        File appMusic = mContext.getExternalFilesDir(Environment.DIRECTORY_MUSIC);
        if (usableDownloadDirectory(appMusic)) return appMusic.getAbsolutePath();
        File internal = new File(mContext.getFilesDir(), "downloads");
        if (!usableDownloadDirectory(internal)) throw new IllegalStateException("No writable app download folder");
        return internal.getAbsolutePath();
    }

    // Resolve only an exact, finished, complete transfer owned by this client.
    // The WebView never gets to request an arbitrary file path.
    DownloadTransfer completedDownload(String id) {
        DownloadTransfer transfer = mTransfers.get(id);
        if (transfer == null) return null;
        synchronized (transfer) {
            if (mTransfers.get(id) != transfer || !"Finished".equals(transfer.status) || transfer.userCancelled || transfer.localFilePath == null || transfer.size <= 0) return null;
            try {
                File f = new File(transfer.localFilePath);
                if (!f.getCanonicalFile().equals(f.getAbsoluteFile()) || !f.isFile() || !f.canRead() || f.length() != transfer.size) return null;
                return transfer;
            } catch (IOException invalid) { return null; }
        }
    }

    public String getSharedDir() {
        SoulseekShareCatalog catalog=mShare;return catalog==null?"":catalog.label;
    }

    private boolean appDownloadDirectory(File requested) {
        try {
            File canonical = requested.getCanonicalFile();
            File[] roots = {mContext.getFilesDir(), mContext.getExternalFilesDir(Environment.DIRECTORY_MUSIC)};
            for (File root : roots) if (root != null) {
                File r = root.getCanonicalFile();
                if (canonical.equals(r) || canonical.getPath().startsWith(r.getPath()+File.separator)) return true;
            }
        } catch (IOException invalid) { return false; }
        return false;
    }

    public void setDownloadsDir(String dir) {
        if (dir == null || dir.trim().isEmpty()) return;
        try {
            File requested = new File(dir.trim()).getCanonicalFile();
            if (!appDownloadDirectory(requested) || !usableDownloadDirectory(requested)) throw new IllegalArgumentException("Choose the app download folder. Other folders require Android storage authorization.");
            mPrefs.edit().putString("slsk_downloads_dir",requested.getAbsolutePath()).apply();
        } catch (IOException invalid) { throw new IllegalArgumentException("Download folder is unavailable"); }
    }

    String getShareTree(){return mPrefs.getString("slsk_share_tree", "");}
    void saveShareTree(String tree){mPrefs.edit().putString("slsk_share_tree",tree).apply();}
    public void setSharedDir(String dir) {
        // Only the native picker may grant a share, never a path supplied by WebView.
        if(dir==null||dir.isEmpty()){saveShareTree("");setShareCatalog(null);}
    }

    private synchronized void startLocalListenServer() {
        if (mLocalListenServer != null && !mLocalListenServer.isClosed()) return;
        try {
            final ServerSocket listener = new ServerSocket(0);
            final long generation = mConnectionGeneration;
            mLocalListenServer = listener;
            mLocalListenPort = listener.getLocalPort();
            mControlExecutor.submit(() -> {
                while (!listener.isClosed()) {
                    try {
                        Socket peerSocket = listener.accept();
                        if (!mIsConnected || listener.isClosed()) { peerSocket.close(); continue; }
                        peerSocket.setSoTimeout(10000);
                        mIncomingSockets.add(peerSocket);
                        try {
                            mIncomingPool.execute(() -> {
                                try { handleIncomingPeerSocket(peerSocket, generation); }
                                finally {
                                    mIncomingSockets.remove(peerSocket);
                                    try { peerSocket.close(); } catch (IOException ignored) {}
                                }
                            });
                        } catch (java.util.concurrent.RejectedExecutionException busy) {
                            mIncomingSockets.remove(peerSocket);
                            peerSocket.close();
                        }
                        if (listener.isClosed()) peerSocket.close();
                    } catch (Exception e) {
                        if (listener.isClosed()) break;
                        Log.w(TAG, "Listen server accept error: " + e.getMessage());
                    }
                }
            });
        } catch (Exception e) {
            try { if (mLocalListenServer != null) mLocalListenServer.close(); } catch (IOException ignored) {}
            mLocalListenServer = null; mLocalListenPort = 0;
            Log.e(TAG, "Failed to bind local listen server", e);
        }
    }

    private void handleIncomingPeerSocket(Socket socket, long generation) {
        try {
            InputStream in = socket.getInputStream();
            // Read initial message length (4 bytes LE)
            byte[] lenBuf = new byte[4];
            if (readExact(in, lenBuf) < 4) {
                socket.close();
                return;
            }
            int msgLen = ByteBuffer.wrap(lenBuf).order(ByteOrder.LITTLE_ENDIAN).getInt();
            if (msgLen < 1 || msgLen > 65536) {
                socket.close();
                return;
            }

            byte[] body = new byte[msgLen];
            if (readExact(in, body) < msgLen) {
                socket.close();
                return;
            }

            ByteBuffer buf = ByteBuffer.wrap(body).order(ByteOrder.LITTLE_ENDIAN);
            byte code = buf.get();

            if (code == 0) {
                // PierceFirewall
                byte[] tokenBytes = new byte[4];
                buf.get(tokenBytes);
                String tokenHex = bytesToHex(tokenBytes);
                if (buf.hasRemaining()) return;
                if(takeUploadFirewall(socket,tokenHex,generation))return;
                IndirectPeer request = takeIndirectPeer(tokenHex, generation);
                if (request == null) return;
                socket.setSoTimeout(15000);
                PeerConnection peer = new PeerConnection(socket, request.username);
                registerPeer(request.username, peer, generation);
                flushPendingDownloadsForPeer(request.username, peer);
                peer.readLoopInline();
                return;
            } else if (code == 1) {
                // PeerInit
                String username = readStr(buf);
                String type = readStr(buf);
                if(!validPeerUsername(username) || generation != mConnectionGeneration || !mIsConnected)return;
                byte[] tokenBytes = new byte[4];
                if (buf.remaining() >= 4) {
                    buf.get(tokenBytes);
                }
                String tokenHex = bytesToHex(tokenBytes);
                Log.d(TAG, "Incoming peer initialization");

                if ("F".equalsIgnoreCase(type)) {
                    // Incoming file transfer stream!
                    handleIncomingFileTransfer(socket, in, username, tokenHex);
                    return;
                } else if ("P".equalsIgnoreCase(type)) {
                    // Incoming peer message stream
                    socket.setSoTimeout(15000);
                    PeerConnection peerConn = new PeerConnection(socket, username);
                    registerPeer(username,peerConn,generation);
                    flushPendingDownloadsForPeer(username, peerConn);
                    peerConn.readLoopInline();
                    return;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Incoming peer socket error: " + e.getMessage());
        }
    }

    private void handleIncomingFileTransfer(Socket socket, InputStream in, String username, String initTokenHex) {
        // Run inline: lifetime and resource usage remain bounded by the inbound pool.
        try {
            socket.setSoTimeout(30000);
            byte[] fileTokBytes = new byte[4];
            if (readExact(in, fileTokBytes) != 4) return;
            streamIncomingFile(socket, in, username, bytesToHex(fileTokBytes));
        } catch (Exception e) {
            Log.w(TAG, "Incoming file transfer failed");
        }
    }

    private void streamIncomingFile(Socket socket, InputStream in, String username, String tokenHex) throws IOException {
        String key = transferKey(username, tokenHex);
        DownloadTransfer transfer = key == null ? null : mTransfersByToken.get(key);
        if (transfer == null || !claimTransfer(transfer, socket, tokenHex)) {
            socket.close();
            return;
        }
        try {
            socket.setSoTimeout(30000);
            // Send 8-byte LE FileOffset (0 or existing .part bytes)
            long startOffset = 0;
            File partFile = new File(transfer.partFilePath);
            if (partFile.exists()) {
                startOffset = partFile.length();
            }
            if (startOffset > transfer.size) throw new IOException("Invalid resume offset");
            transfer.bytesDownloaded = startOffset;
            OutputStream out = socket.getOutputStream();
            byte[] offsetBuf = new byte[8];
            ByteBuffer.wrap(offsetBuf).order(ByteOrder.LITTLE_ENDIAN).putLong(startOffset);
            out.write(offsetBuf);
            out.flush();

            // Stream raw file bytes into .part file
            try (FileOutputStream fos = new FileOutputStream(partFile, startOffset > 0)) {
                byte[] buffer = new byte[32768];
                long lastTime = System.currentTimeMillis();
                long lastBytes = startOffset;

                while (!transfer.userCancelled && !transfer.userPaused && transfer.bytesDownloaded < transfer.size) {
                    int read = in.read(buffer);
                    if (read == -1) break; // EOF
                    if (read > 0) {
                        if (read > transfer.size - transfer.bytesDownloaded) throw new IOException("Peer exceeded advertised file size");
                        fos.write(buffer, 0, read);
                        transfer.bytesDownloaded += read;

                        if (transfer.size > 0) {
                            transfer.progressPct = (int) Math.min(99, (transfer.bytesDownloaded * 100) / transfer.size);
                        }

                        long now = System.currentTimeMillis();
                        if (now - lastTime >= 500) {
                            double dt = (now - lastTime) / 1000.0;
                            transfer.speed = (int) ((transfer.bytesDownloaded - lastBytes) / dt);
                            lastTime = now;
                            lastBytes = transfer.bytesDownloaded;
                        }

                        if (transfer.size > 0 && transfer.bytesDownloaded >= transfer.size) {
                            break;
                        }
                    }
                }
                fos.flush();
            }

            finalizeTransfer(transfer, partFile);
        } catch (IOException | RuntimeException e) {
            if (!transfer.userPaused && !transfer.userCancelled) transfer.status = "Error: file transfer interrupted";
            throw e;
        } finally { releaseTransfer(transfer, socket, key); }
    }

    private static String transferKey(String username, String token) {
        if (username == null || username.isEmpty() || username.length() > 256 || username.indexOf('\n') >= 0 || token == null || !token.matches("[0-9a-f]{8}")) return null;
        return username.toLowerCase(Locale.ROOT) + "\n" + token;
    }

    private boolean claimTransfer(DownloadTransfer transfer, Socket socket, String token) {
        synchronized (transfer) {
            if (!mIsConnected || transfer.userCancelled || transfer.userPaused || transfer.fileSocket != null ||
                    !"Connecting".equals(transfer.status) || !token.equals(transfer.transferToken) ||
                    mTransfers.get(transfer.id) != transfer) return false;
            transfer.fileSocket = socket;
            transfer.status = "Transferring";
            return true;
        }
    }

    private void releaseTransfer(DownloadTransfer transfer, Socket socket, String key) {
        synchronized (transfer) {
            if (transfer.fileSocket == socket) {
                transfer.fileSocket = null;
                if (key != null) mTransfersByToken.remove(key, transfer);
                transfer.transferToken = null;
                transfer.speed = 0;
            }
        }
        try { socket.close(); } catch (IOException ignored) {}
    }


    private void finalizeTransfer(DownloadTransfer transfer, File partFile) {
        synchronized (transfer) {
        if (transfer.userCancelled || transfer.userPaused || mTransfers.get(transfer.id) != transfer) return;

        if (transfer.size > 0 && transfer.bytesDownloaded == transfer.size && partFile.length() == transfer.size) {
            File targetFile = new File(transfer.localFilePath);
            if (partFile.exists()) {
                if (targetFile.exists() || !partFile.renameTo(targetFile)) { transfer.status = "Error: destination exists or rename failed"; return; }
            }
            transfer.status = "Finished";
            transfer.progressPct = 100;
            transfer.speed = 0;

            // Notify Android MediaStore so track appears immediately in device music library!
            try {
                MediaScannerConnection.scanFile(mContext, new String[]{targetFile.getAbsolutePath()}, null,
                        (path, uri) -> Log.i(TAG, "Scanned newly downloaded track into MediaStore: " + path));
            } catch (Exception e) {
                Log.w(TAG, "MediaScanner error: " + e.getMessage());
            }
        } else { transfer.status = "Error: incomplete download"; transfer.speed = 0; }
        }
    }

    // =========================================================================
    // Soulseek Protocol Connection & Server Communication
    // =========================================================================

    public boolean connect(String username,String password){return connect(username,password,()->true);}
    private boolean connect(String username, String password, java.util.function.BooleanSupplier allowed) {
        if (username == null || username.trim().isEmpty() || username.length()>256 || password == null || password.isEmpty() || password.length()>1024) {
            mLastError = "Valid username and password required"; return false;
        }
        final String user=username.trim(), pass=password;
        final long generation;
        final Socket socket=new Socket();
        final CountDownLatch loginLatch = new CountDownLatch(1);
        final AtomicBoolean successResult = new AtomicBoolean(false);
        synchronized(this) {
            if(!allowed.getAsBoolean()){try{socket.close();}catch(IOException ignored){}return false;}
            if (mIsConnected && mCurrentUsername.equalsIgnoreCase(user) && mCurrentPassword.equals(pass)) { try {socket.close();}catch(IOException ignored){} return true; }
            disconnect(); generation=mConnectionGeneration;
            mIsConnecting=true; mCurrentUsername=user; mCurrentPassword=pass; mLastError=null;
            mPendingLoginLatch=loginLatch;
            mServerSocket=socket; // disconnect can close the socket even while connect() blocks
            mPrefs.edit().putString("slsk_username", user).remove("slsk_password").apply();
            startLocalListenServer();
            try {
                mControlExecutor.execute(() -> {
                    try {
                        if(generation!=mConnectionGeneration)return;
                        socket.connect(mTestServerAddress!=null?mTestServerAddress:new InetSocketAddress(SLSK_SERVER_HOST,SLSK_SERVER_PORT),10000);
                        socket.setTcpNoDelay(true);socket.setKeepAlive(true);socket.setSoTimeout(10000);
                        final InputStream in=socket.getInputStream(); final OutputStream out=socket.getOutputStream();
                        synchronized(this){if(generation!=mConnectionGeneration||mServerSocket!=socket)return; mServerOut=out;}
                        sendLoginMessage(user,pass,out);
                        runServerReaderLoop(socket,in,generation,loginLatch,successResult);
                    } catch(Exception e) {
                        synchronized(this){if(generation==mConnectionGeneration&&mServerSocket==socket){disconnect();mLastError="Soulseek connection failed";}}
                    } finally { try{socket.close();}catch(IOException ignored){} loginLatch.countDown(); }
                });
            } catch(java.util.concurrent.RejectedExecutionException busy){disconnect();mLastError="Connection workers busy";return false;}
        }
        boolean done=false;
        try {done=loginLatch.await(10,TimeUnit.SECONDS);}catch(InterruptedException e){Thread.currentThread().interrupt();}
        synchronized(this){
            if(generation!=mConnectionGeneration)return false;
            if(!done){disconnect();mLastError="Connection timed out";return false;}
            return successResult.get()&&mIsConnected;
        }
    }

    public synchronized void disconnect() {
        ++mConnectionGeneration; mIsConnected=false; mIsConnecting=false;
        cancelUploads();mUploadPool.getQueue().clear();mUploadCompleted.set(0);
        if(mPendingLoginLatch!=null){mPendingLoginLatch.countDown();mPendingLoginLatch=null;}
        mControlExecutor.getQueue().clear();
        closeServerConnection();
        for(Socket socket:mOutgoingSockets)try{socket.close();}catch(IOException ignored){}
        mOutgoingSockets.clear();
        mExecutor.getQueue().clear(); mPeerPool.getQueue().clear();
        for (PeerConnection peer : mActivePeers.values()) try { peer.socket.close(); } catch (IOException ignored) {}
        mActivePeers.clear();
        for (DownloadTransfer transfer : mTransfers.values()) {
            synchronized (transfer) {
                if (!"Finished".equals(transfer.status) && !transfer.userCancelled) { transfer.userPaused = true; transfer.status = "Paused"; }
                if (transfer.fileSocket == null) transfer.transferToken = null;
                try { if (transfer.fileSocket != null) transfer.fileSocket.close(); } catch (IOException ignored) {}
            }
        }
        mTransfersByToken.clear(); mIndirectPeers.clear(); mPeerAddresses.clear(); mSearchResults.clear(); mSearchStates.clear();
        try { if (mLocalListenServer != null) mLocalListenServer.close(); } catch (Exception ignored) {}
        mLocalListenServer = null;
        mLocalListenPort = 0;
        for (Socket socket : mIncomingSockets) {
            try { socket.close(); } catch (IOException ignored) {}
        }
        mIsConnected = false;
        mIsConnecting = false;
        mLastError = null;
    }

    public synchronized void logout() {
        disconnect();
        mCurrentUsername = "";
        mCurrentPassword = "";
        mPrefs.edit().remove("slsk_username").remove("slsk_password").apply();
    }

    private void closeServerConnection() {
        try {
            if (mServerSocket != null && !mServerSocket.isClosed()) {
                mServerSocket.close();
            }
        } catch (Exception ignored) {}
        mServerSocket = null;
        mServerOut = null;

        mIsConnected = false;
    }

    private void sendLoginMessage(String username, String password, OutputStream out) throws Exception {
        MessageDigest md5 = MessageDigest.getInstance("MD5");
        byte[] hash = md5.digest((username + password).getBytes(StandardCharsets.UTF_8));
        StringBuilder hexHash = new StringBuilder();
        for (byte b : hash) hexHash.append(String.format("%02x", b & 0xFF));

        byte[] uBytes = username.getBytes(StandardCharsets.UTF_8);
        byte[] pBytes = password.getBytes(StandardCharsets.UTF_8);
        byte[] hBytes = hexHash.toString().getBytes(StandardCharsets.UTF_8);

        // Code 1 (4), uLen (4), uBytes, pLen (4), pBytes, version 160 (4), hLen (4), hBytes, minor 17 (4)
        int payloadLen = 4 + 4 + uBytes.length + 4 + pBytes.length + 4 + 4 + hBytes.length + 4;
        ByteBuffer buf = ByteBuffer.allocate(4 + payloadLen).order(ByteOrder.LITTLE_ENDIAN);
        buf.putInt(payloadLen);
        buf.putInt(1); // code 1
        buf.putInt(uBytes.length);
        buf.put(uBytes);
        buf.putInt(pBytes.length);
        buf.put(pBytes);
        buf.putInt(160); // version
        buf.putInt(hBytes.length);
        buf.put(hBytes);
        buf.putInt(17); // minor

        out.write(buf.array()); out.flush();
    }

    private void sendSetStatus(int status) {
        try {
            ByteBuffer buf = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(8); // payload len (code 4 + status 4)
            buf.putInt(28); // code 28
            buf.putInt(status); // 2 = online
            writeServer(buf.array());
        } catch (Exception e) {
            Log.w(TAG, "sendSetStatus failed: " + e.getMessage());
            mIsConnected = false;
        }
    }

    private void sendSetWaitPort(int port) {
        try {
            ByteBuffer buf = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(8); // payload len (code 4 + port 4)
            buf.putInt(2); // code 2
            buf.putInt(port);
            writeServer(buf.array());
        } catch (Exception e) {
            Log.w(TAG, "sendSetWaitPort failed: " + e.getMessage());
        }
    }

    private void sendSharedFoldersFiles(int folders, int files) {
        try {
            ByteBuffer buf = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(12); // payload len (code 4 + folders 4 + files 4)
            buf.putInt(35); // code 35
            buf.putInt(folders);
            buf.putInt(files);
            writeServer(buf.array());
        } catch (Exception e) {
            Log.w(TAG, "sendSharedFoldersFiles failed: " + e.getMessage());
        }
    }

    private void sendHaveNoParents(boolean flag) {
        try {
            ByteBuffer buf = ByteBuffer.allocate(9).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(5); // payload len (code 4 + bool 1)
            buf.putInt(71); // code 71
            buf.put((byte)(flag ? 1 : 0));
            writeServer(buf.array());
        } catch (Exception e) {
            Log.w(TAG, "sendHaveNoParents failed: " + e.getMessage());
        }
    }

    private static String unpackIp(ByteBuffer buf) {
        byte[] ipBytes = new byte[4];
        buf.get(ipBytes);
        // Soulseek protocol packs IPv4 octets in reverse byte order
        return (ipBytes[3] & 0xFF) + "." + (ipBytes[2] & 0xFF) + "." +
               (ipBytes[1] & 0xFF) + "." + (ipBytes[0] & 0xFF);
    }

    private void writeServer(byte[] data) throws IOException {
        synchronized (mServerWriteLock) {
            final OutputStream out=mServerOut;
            if (out == null) {
                throw new IOException("Server output stream is closed");
            }
            out.write(data);
            out.flush();
        }
    }

    private void runServerReaderLoop(Socket socket, InputStream in, long generation, CountDownLatch loginLatch, AtomicBoolean successResult) {
        try {
            byte[] lenBuf = new byte[4];
            while (generation==mConnectionGeneration && !socket.isClosed()) {
                if (readExact(in, lenBuf) < 4) break;
                int msgLen = ByteBuffer.wrap(lenBuf).order(ByteOrder.LITTLE_ENDIAN).getInt();
                if (msgLen < 4 || msgLen > 5242880) break; // sanity check

                byte[] payload = new byte[msgLen];
                if (readExact(in, payload) < msgLen) break;

                ByteBuffer buf = ByteBuffer.wrap(payload).order(ByteOrder.LITTLE_ENDIAN);
                int code = buf.getInt();

                synchronized(this) {
                if (generation!=mConnectionGeneration || mServerSocket!=socket) return;
                if (!mIsConnected && code!=1) throw new IOException("Unexpected message before login");
                switch (code) {
                    case 1: { // Login response
                        if(mIsConnected)throw new IOException("Duplicate login response");
                        byte success = buf.get();
                        if (success == 1) {
                            String greet = readStr(buf);
                            Log.i(TAG, "Soulseek login successful! " + greet);
                            socket.setSoTimeout(0);
                            mIsConnected = true;
                            mIsConnecting = false;
                            mLastError = null;
                            successResult.set(true);

                            // Announce port and status
                            if (mLocalListenPort > 0) {
                                sendSetWaitPort(mLocalListenPort);
                            }
                            SoulseekShareCatalog catalog=mShare;sendSharedFoldersFiles(catalog==null?0:catalog.folders.size(),catalog==null?0:catalog.entries.size());
                            sendSetStatus(2); // online

                            loginLatch.countDown();
                        } else {
                            String reason = readStr(buf);
                            Log.w(TAG, "Soulseek login failed: " + reason);
                            mIsConnected = false;
                            mIsConnecting = false;
                            mLastError = reason;
                            successResult.set(false);
                            loginLatch.countDown();
                            return;
                        }
                        break;
                    }

                    case 3: { // GetPeerAddress response
                        String user = readStr(buf);
                        String ipStr = unpackIp(buf);
                        int port = buf.getInt();
                        Log.d(TAG, "Peer address response received");
                        if (PeerAddressPolicy.permitted(ipStr,port) && validPeerUsername(user)) {
                            if(mPeerAddresses.size()>=2048)mPeerAddresses.clear();
                            mPeerAddresses.put(user, new PeerAddr(ipStr, port));
                        }
                        synchronized (mPeerAddresses) {
                            mPeerAddresses.notifyAll();
                        }
                        break;
                    }

                    case 18: { // ConnectToPeer request relayed from server
                        String user = readStr(buf);
                        String type = readStr(buf);
                        String ipStr = unpackIp(buf);
                        int port = buf.getInt();
                        byte[] tokenBytes = new byte[4];
                        buf.get(tokenBytes);

                        if (!PeerAddressPolicy.permitted(ipStr,port) || !validPeerUsername(user)) {
                            break;
                        }
                        if(mPeerAddresses.size()>=2048)mPeerAddresses.clear();
                        mPeerAddresses.put(user, new PeerAddr(ipStr, port));

                        if ("P".equalsIgnoreCase(type)) {
                            try {mPeerPool.execute(() -> piercePeerConnection(user, ipStr, port, tokenBytes,generation));}catch(java.util.concurrent.RejectedExecutionException busy) { /* bounded peer queue */ }
                        } else if ("F".equalsIgnoreCase(type)) {
                            try {mExecutor.execute(() -> pierceFileConnection(user, ipStr, port, tokenBytes,generation));}catch(java.util.concurrent.RejectedExecutionException busy) { /* bounded peer queue */ }
                        }
                        break;
                    }

                    case 26: {String user=readStr(buf);int token=buf.getInt();String query=readStr(buf);answerShareSearch(user,token,query,generation);break;}
                    case 93: {if(buf.remaining()>5&&buf.get()==3&&buf.getInt()==49){String user=readStr(buf);int token=buf.getInt();answerShareSearch(user,token,readStr(buf),generation);}break;}
                    case 22: { // Private message
                        int msgId = buf.getInt();
                        // Ack message so server doesn't repeat it
                        ByteBuffer ack = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN);
                        ack.putInt(8);
                        ack.putInt(23); // code 23
                        ack.putInt(msgId);
                        writeServer(ack.array());
                        break;
                    }

                    default:
                        // Ignore other server codes
                        break;
                }
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Server reader loop terminated: " + e.getMessage());
        } finally {
            synchronized(this){if(generation==mConnectionGeneration&&mServerSocket==socket){String error=mLastError;disconnect();mLastError=error;}}
            loginLatch.countDown();
        }
    }

    // =========================================================================
    // Search Implementation
    // =========================================================================

    private static String normalizeSearchQuery(String query) {
        String[] parts = query.trim().split("\\s+");
        StringBuilder sb = new StringBuilder();
        for (String part : parts) {
            if ("-".equals(part) || part.isEmpty()) continue;
            if (sb.length() > 0) sb.append(' ');
            sb.append(part);
        }
        return sb.length() > 0 ? sb.toString() : query.trim();
    }

    public synchronized int search(String query) {
        if (!mIsConnected || query == null || query.length() > 1024 || query.trim().isEmpty()) {
            return 0;
        }
        final String cleanQuery = normalizeSearchQuery(query);
        int token = mTokenGenerator.incrementAndGet();
        // Prune oldest search caches if > 8 stored
        if (mSearchResults.size() >= 8) {
            Integer oldestKey = mSearchResults.keySet().stream().min(Integer::compareTo).orElse(null);
            if (oldestKey != null) { mSearchResults.remove(oldestKey); mSearchStates.remove(oldestKey); }
        }
        mSearchResults.put(token, Collections.synchronizedList(new ArrayList<>()));
        mSearchStates.put(token, "pending");
        final long generation = mConnectionGeneration;

        try { mExecutor.submit(() -> {
            try {
                if (!mIsConnected || generation != mConnectionGeneration || !mSearchStates.containsKey(token)) {
                    mSearchStates.replace(token, "pending", "failed");
                    return;
                }

                // FileSearch Message (Code 26): int32(26), int32(token), str(query)
                byte[] qBytes = cleanQuery.getBytes(StandardCharsets.UTF_8);
                int payloadLen = 4 + 4 + 4 + qBytes.length;
                ByteBuffer buf = ByteBuffer.allocate(4 + payloadLen).order(ByteOrder.LITTLE_ENDIAN);
                buf.putInt(payloadLen);
                buf.putInt(26); // code 26
                buf.putInt(token); // 4-byte token
                buf.putInt(qBytes.length);
                buf.put(qBytes);

                try {
                    synchronized (mServerWriteLock) {
                        OutputStream output = mServerOut;
                        if (output == null || generation != mConnectionGeneration || !mIsConnected) throw new IOException("Connection changed");
                        output.write(buf.array());
                        output.flush();
                    }
                } catch (IOException ioEx) {
                    synchronized (this) { if (generation == mConnectionGeneration) { disconnect(); mLastError = "Search write failed"; } }
                    throw ioEx;
                }
                Log.d(TAG, "Soulseek search sent");
                mScheduler.schedule(() -> {
                    List<SlskResult> list = mSearchResults.get(token);
                    if (list != null) synchronized (list) {
                        if (generation == mConnectionGeneration) mSearchStates.replace(token, "pending", "complete");
                    }
                }, SEARCH_WINDOW_MS, TimeUnit.MILLISECONDS);
            } catch (Exception e) {
                if (generation == mConnectionGeneration) mSearchStates.replace(token, "pending", "failed");
                Log.e(TAG, "Search broadcast error: " + e.getMessage());
            }
        }); } catch (java.util.concurrent.RejectedExecutionException rejected) { mSearchStates.replace(token, "pending", "failed"); }

        return token;
    }

    public JSONObject getResultsJson(int token, int limit, int offset) {
        JSONObject root = new JSONObject();
        try {
            List<SlskResult> allItems = mSearchResults.get(token);
            if (allItems == null || !mSearchStates.containsKey(token)) {
                root.put("ok", false); root.put("state", "failed"); root.put("error", "Search expired or disconnected"); return root;
            }
            limit = Math.max(1, Math.min(1000, limit));

            int total;
            String state;
            JSONArray arr = new JSONArray();
            synchronized (allItems) {
                // Snapshot count and completion state together; a final peer
                // batch must not disappear from a completed page.
                state = mSearchStates.getOrDefault(token, "failed");
                total = allItems.size();
                int start = Math.max(0, Math.min(offset, total));
                int end = Math.max(start, Math.min(start + limit, total));
                for (int i = start; i < end; i++) {
                    SlskResult r = allItems.get(i);
                    JSONObject item = new JSONObject();
                    item.put("index", i);
                    item.put("username", r.username != null ? r.username : "");
                    item.put("filePath", r.filePath != null ? r.filePath : "");
                    item.put("filename", r.filename != null ? r.filename : "");
                    item.put("extension", r.extension != null ? r.extension.toUpperCase(Locale.ROOT) : "MP3");
                    item.put("size", r.size);
                    item.put("sizeFormatted", formatSizeHuman(r.size));
                    item.put("freeSlots", r.freeSlots);
                    item.put("queuePosition", r.queuePosition);
                    item.put("speed", r.speed);
                    item.put("speedFormatted", formatSpeedHuman(r.speed));
                    item.put("bitrate", r.bitrate != null ? r.bitrate : JSONObject.NULL);
                    item.put("bitrateSource", r.bitrateSource != null ? r.bitrateSource : "unknown");
                    item.put("duration", r.duration != null ? r.duration : JSONObject.NULL);
                    item.put("sampleRate", r.sampleRate != null ? r.sampleRate : JSONObject.NULL);
                    item.put("bitDepth", r.bitDepth != null ? r.bitDepth : JSONObject.NULL);
                    item.put("artistGuess", r.artistGuess != null ? r.artistGuess : "");
                    item.put("albumGuess", r.albumGuess != null ? r.albumGuess : "");
                    item.put("isLossless", r.isLossless);
                    item.put("isHighBitrate", r.isHighBitrate);
                    arr.put(item);
                }
            }

            root.put("ok", true);
            root.put("token", token);
            root.put("total", total);
            root.put("count", arr.length());
            root.put("state", state);
            root.put("items", arr);
        } catch (Exception e) {
            try {
                root.put("ok", false);
                root.put("error", e.getMessage());
                root.put("items", new JSONArray());
            } catch (Exception ignored) {}
        }
        return root;
    }

    // =========================================================================
    // Peer Connections & Decompression
    // =========================================================================

    /**
     * Outbound response to a server-relayed ConnectToPeer (Code 18) for a "P" stream.
     * Must send PierceFireWall: [uint32 length = 5][uint8 code = 0][uint32 pierceToken].
     */
    private synchronized Socket openOutgoingSocket(long generation) throws IOException {
        if(!mIsConnected||generation!=mConnectionGeneration)throw new IOException("Connection no longer active");
        if(mOutgoingSockets.size()>=48)throw new IOException("Peer socket limit reached");
        Socket socket=new Socket();mOutgoingSockets.add(socket);return socket;
    }
    private synchronized void registerPeer(String username,PeerConnection peer,long generation)throws IOException{
        if(generation!=mConnectionGeneration||!mIsConnected||peer.socket.isClosed())throw new IOException("Connection no longer active");
        PeerConnection old=mActivePeers.put(username,peer);
        if(old!=null&&old!=peer)try{old.socket.close();}catch(IOException ignored){}
    }
    private void piercePeerConnection(String username, String host, int port, byte[] tokenBytes,long generation) {
        Socket socket = null;
        try {
            socket = openOutgoingSocket(generation);
            socket.connect(PeerAddressPolicy.endpoint(host,port), 4500);
            socket.setTcpNoDelay(true);
            socket.setSoTimeout(15000);

            ByteBuffer buf = ByteBuffer.allocate(9).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(5); // payload length: 1 byte code + 4 byte token
            buf.put((byte) 0); // code 0 = PierceFireWall
            buf.put(tokenBytes, 0, 4);

            OutputStream out = socket.getOutputStream();
            out.write(buf.array());
            out.flush();

            PeerConnection pc = new PeerConnection(socket, username);
            registerPeer(username,pc,generation);
            flushPendingDownloadsForPeer(username, pc);
            pc.readLoopInline();
        } catch (Exception e) {
            if (socket != null) try { socket.close(); } catch (Exception ignored) {}
        } finally { if(socket!=null)mOutgoingSockets.remove(socket); }
    }

    /**
     * Outbound response to a server-relayed ConnectToPeer (Code 18) for an "F" file transfer stream.
     * Sends PierceFireWall (Code 0 + pierceToken), reads 4-byte FileTransferInit (transferToken),
     * sends 8-byte FileOffset, and streams raw audio bytes to disk.
     */
    private void pierceFileConnection(String username, String host, int port, byte[] pierceTokenBytes,long generation) {
        Socket socket = null;
        try {
            socket = openOutgoingSocket(generation);
            socket.connect(PeerAddressPolicy.endpoint(host,port), 10000);
            socket.setTcpNoDelay(true);
            socket.setSoTimeout(30000);

            ByteBuffer buf = ByteBuffer.allocate(9).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(5);
            buf.put((byte) 0); // PierceFireWall
            buf.put(pierceTokenBytes, 0, 4);

            OutputStream out = socket.getOutputStream();
            out.write(buf.array());
            out.flush();

            InputStream in = socket.getInputStream();
            byte[] fileTokBytes = new byte[4];
            String fileTokenHex = null;
            if (readExact(in, fileTokBytes) == 4) {
                fileTokenHex = bytesToHex(fileTokBytes);
            }
            streamIncomingFile(socket, in, username, fileTokenHex);
        } catch (Exception e) {
            Log.w(TAG, "Pierce file connection to " + username + " failed: " + e.getMessage());
        } finally {
            if (socket != null) {
                try { socket.close(); } catch (Exception ignored) {}
                mOutgoingSockets.remove(socket);
            }
        }
    }

    /**
     * Unsolicited direct outbound PeerInit (Code 1) connection initiated by us (e.g. for downloading).
     */
    private PeerConnection dialDirectPeerConnection(String username, String host, int port) {
        Socket socket=null;long generation=mConnectionGeneration;
        try {
            socket = openOutgoingSocket(generation);
            socket.connect(PeerAddressPolicy.endpoint(host,port), 5000);
            socket.setTcpNoDelay(true);
            socket.setSoTimeout(30000);

            // Send PeerInit (code 1, ourUsername, 'P', uint32(0))
            byte[] uBytes = mCurrentUsername.getBytes(StandardCharsets.UTF_8);
            byte[] tBytes = "P".getBytes(StandardCharsets.UTF_8);

            int pLen = 1 + 4 + uBytes.length + 4 + tBytes.length + 4;
            ByteBuffer buf = ByteBuffer.allocate(4 + pLen).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(pLen);
            buf.put((byte) 1); // code 1 = PeerInit
            buf.putInt(uBytes.length);
            buf.put(uBytes);
            buf.putInt(tBytes.length);
            buf.put(tBytes);
            buf.putInt(0); // 0 token for direct PeerInit

            OutputStream out = socket.getOutputStream();
            out.write(buf.array());
            out.flush();

            PeerConnection pc = new PeerConnection(socket, username);
            registerPeer(username,pc,generation);
            mPeerPool.execute(pc::readLoopInline);
            return pc;
        } catch (Exception e) {
            if(socket!=null){mOutgoingSockets.remove(socket);try{socket.close();}catch(IOException ignored){}PeerConnection active=mActivePeers.get(username);if(active!=null&&active.socket==socket)mActivePeers.remove(username,active);}
            Log.d(TAG, "Direct peer connection failed");
            return null;
        }
    }

    private void flushPendingDownloadsForPeer(String username, PeerConnection peerConn) {
        if (username == null || peerConn == null) return;
        for (DownloadTransfer d : mTransfers.values()) {
            if (username.equalsIgnoreCase(d.username) && !d.userCancelled && !d.userPaused &&
                    ("Connecting".equals(d.status) || "Queued".equals(d.status))) {
                sendQueueUploadMessages(peerConn, d);
            }
        }
    }

    private void sendQueueUploadMessages(PeerConnection peerConn, DownloadTransfer transfer) {
        sendQueueUploadMessages(peerConn, transfer, transfer.attemptGeneration);
    }

    private void sendQueueUploadMessages(PeerConnection peerConn, DownloadTransfer transfer, long attempt) {
        synchronized (transfer) {
            if (!ownsAttempt(transfer, attempt) || transfer.queueSentAttempt == attempt || transfer.transferToken != null || transfer.fileSocket != null) return;
            transfer.queueSentAttempt = attempt;
            transfer.lastQueueReplyNanos = 0;
        }
        byte[] vBytes = transfer.virtualPath.getBytes(StandardCharsets.UTF_8);
        // Send QueueUpload (Code 43)
        ByteBuffer qUp = ByteBuffer.allocate(4 + 4 + vBytes.length).order(ByteOrder.LITTLE_ENDIAN);
        qUp.putInt(43);
        qUp.putInt(vBytes.length);
        qUp.put(vBytes);
        if (!peerConn.send(qUp.array())) {
            synchronized (transfer) { if (ownsAttempt(transfer, attempt) && transfer.transferToken == null && transfer.fileSocket == null) { transfer.status = "Error: peer connection closed"; } }
            return;
        }

        // Send PlaceInQueueRequest (Code 51)
        ByteBuffer pInQ = ByteBuffer.allocate(4 + 4 + vBytes.length).order(ByteOrder.LITTLE_ENDIAN);
        pInQ.putInt(51);
        pInQ.putInt(vBytes.length);
        pInQ.put(vBytes);
        peerConn.send(pInQ.array());
        synchronized (transfer) { if (ownsAttempt(transfer, attempt) && transfer.transferToken == null && "Connecting".equals(transfer.status)) transfer.status = "Queued"; }
        mScheduler.schedule(() -> checkQueueResponse(transfer, attempt), 90, TimeUnit.SECONDS);
    }

    // No queue-position response or file offer means the request may have been lost.
    // An acknowledged remote queue is not failed simply because it is long.
    void checkQueueResponse(DownloadTransfer d, long attempt) {
        synchronized(d) {
            if(ownsAttempt(d,attempt) && d.queueSentAttempt==attempt && d.lastQueueReplyNanos==0 && d.fileSocket==null && d.transferToken==null && "Queued".equals(d.status)) {
                d.status="Error: peer queue did not respond; retry download";
                d.speed=0;
            }
        }
    }

    public class PeerConnection {
        public final Socket socket;
        public final String username;
        private final OutputStream out;
        private final InputStream in;

        public PeerConnection(Socket socket, String username) throws IOException {
            this.socket = socket;
            this.username = username;
            this.out = socket.getOutputStream();
            this.in = socket.getInputStream();
        }

        public boolean send(byte[] payload) {
            try {
                ByteBuffer buf = ByteBuffer.allocate(4 + payload.length).order(ByteOrder.LITTLE_ENDIAN);
                buf.putInt(payload.length);
                buf.put(payload);
                synchronized (out) {
                    out.write(buf.array());
                    out.flush();
                }
                return true;
            } catch (Exception ignored) {
                try { socket.close(); } catch (IOException ignoredClose) {}
                return false;
            }
        }

        public void readLoopInline() {
            try {
                byte[] lenBuf = new byte[4];
                while (!socket.isClosed()) {
                    if (readExact(in, lenBuf) < 4) break;
                    int msgLen = ByteBuffer.wrap(lenBuf).order(ByteOrder.LITTLE_ENDIAN).getInt();
                    if (msgLen < 4 || msgLen > 5242880) break;

                    byte[] payload = new byte[msgLen];
                    if (readExact(in, payload) < msgLen) break;

                    ByteBuffer buf = ByteBuffer.wrap(payload).order(ByteOrder.LITTLE_ENDIAN);
                    int code = buf.getInt();

                    handlePeerMessage(this, code, buf, payload);
                }
            } catch (Exception ignored) {
            } finally {
                try { socket.close(); } catch (Exception ignored) {}
                mActivePeers.remove(username, this);
                mOutgoingSockets.remove(socket);
            }
        }
    }

    private void handlePeerMessage(PeerConnection peer, int code, ByteBuffer buf, byte[] rawPayload) {
        if (!mIsConnected || peer.socket.isClosed() || mActivePeers.get(peer.username)!=peer) return;
        switch (code) {
            case 4: { SoulseekShareCatalog catalog=mShare;try{peer.send(catalog==null?new SoulseekShareCatalog.Builder().build("").browse:catalog.browse);}catch(IOException ignored){}break; }
            case 15: { boolean has=mShare!=null&&!mShare.entries.isEmpty();peer.send(new SoulseekShareCatalog.Wire().i(16).s("CachyMusic").b(0).i(has?1:0).i(uploadCount()).b(has&&uploadCount()==0?1:0).bytes());break; }
            case 36: {int token=buf.getInt();String folder=readStr(buf);SoulseekShareCatalog catalog=mShare;if(folder.length()>512)break;try{if(catalog!=null)peer.send(catalog.folder(token,folder));}catch(IOException ignored){}break;}
            case 43: {queueUpload(peer,readStr(buf));break;}
            case 51: {String path=readStr(buf);int pos=-1;synchronized(mUploadLock){if(mUpload!=null&&mUpload.user.equals(peer.username)&&mUpload.entry.path.equals(path))pos=0;else{int i=1;for(UploadJob job:mUploadQueue){if(job.user.equals(peer.username)&&job.entry.path.equals(path)){job.peer=peer;pos=i;break;}i++;}}}if(pos>=0)peer.send(new SoulseekShareCatalog.Wire().i(44).s(path).i(pos).bytes());else rejectUpload(peer,path,"Not queued");break;}
            case 9: { // FileSearchResult (Zlib Compressed)
                try {
                    int compressedOffset = 4; // after code 9
                    int compressedLen = rawPayload.length - compressedOffset;
                    byte[] decompressed = inflateZlib(rawPayload, compressedOffset, compressedLen);
                    if (decompressed != null && decompressed.length > 0) {
                        parseFileSearchResult(peer.username, decompressed);
                    }
                } catch (Exception e) {
                    Log.d(TAG, "Error decompressing search result: " + e.getMessage());
                }
                break;
            }

            case 40: { // TransferRequest
                int direction = buf.getInt();
                byte[] tokBytes = new byte[4];
                buf.get(tokBytes);
                String tokenHex = bytesToHex(tokBytes);
                String file = readStr(buf);

                if(direction==0){peer.send(new SoulseekShareCatalog.Wire().i(41).i(ByteBuffer.wrap(tokBytes).order(ByteOrder.LITTLE_ENDIAN).getInt()).b(0).s("Queued").bytes());queueUpload(peer,file);break;}
                if (direction == 1) {
                    long reportedSize = buf.remaining() >= 8 ? buf.getLong() : 0L;
                    // Peer is ready to upload the file we queued!
                    DownloadTransfer d = mTransfers.get(downloadIdentity(peer.username, file));
                    if (d != null && !d.userCancelled && !d.userPaused && reportedSize == d.size) {
                        synchronized (d) {
                            if (d.userCancelled || d.userPaused || d.fileSocket != null || !("Queued".equals(d.status) || "Connecting".equals(d.status))) break;
                            String key = transferKey(peer.username, tokenHex);
                            if (key == null) break;
                            DownloadTransfer bound = mTransfersByToken.putIfAbsent(key, d);
                            if (bound != null && bound != d) break;
                            if (d.transferToken != null && !d.transferToken.equals(tokenHex)) mTransfersByToken.remove(transferKey(peer.username, d.transferToken), d);
                            d.transferToken = tokenHex;
                            d.status = "Connecting";
                        }

                        // Send Code 41 TransferResponse (allowed = 1); uploader will open "F" connection
                        ByteBuffer resp = ByteBuffer.allocate(4 + 4 + 1).order(ByteOrder.LITTLE_ENDIAN);
                        resp.putInt(41); // code 41
                        resp.put(tokBytes);
                        resp.put((byte) 1); // allowed = 1
                        final long attempt = d.attemptGeneration;
                        if (!peer.send(resp.array())) {
                            synchronized (d) {
                                if (ownsAttempt(d, attempt) && d.fileSocket == null && tokenHex.equals(d.transferToken)) {
                                    mTransfersByToken.remove(transferKey(d.username, tokenHex), d);
                                    d.transferToken = null; d.status = "Error: transfer response failed";
                                }
                            }
                        } else mScheduler.schedule(() -> {
                            synchronized (d) {
                                if (ownsAttempt(d, attempt) && d.fileSocket == null && tokenHex.equals(d.transferToken)) {
                                    mTransfersByToken.remove(transferKey(d.username, tokenHex), d);
                                    d.transferToken = null; d.status = "Error: file connection timed out; retry download";
                                }
                            }
                        }, 45, TimeUnit.SECONDS);
                    }
                }
                break;
            }

            // Only a matching active upload offer can initiate an outgoing file socket.
            case 41: {acceptUpload(peer,buf);break;}

            case 44: { // PlaceInQueue
                String file = readStr(buf);
                int place = buf.getInt();
                DownloadTransfer d = mTransfers.get(downloadIdentity(peer.username, file));
                if (d != null) synchronized (d) {
                    if (d.fileSocket == null && d.transferToken == null && !d.userCancelled && !d.userPaused && !"Finished".equals(d.status)) {
                        d.queuePosition = Math.max(0, place); d.lastQueueReplyNanos=System.nanoTime(); d.status = "Queued";
                    }
                }
                break;
            }

            case 50: { // UploadDenied
                String file = readStr(buf);
                String reason = readStr(buf);
                DownloadTransfer d = mTransfers.get(downloadIdentity(peer.username, file));
                if (d != null) synchronized (d) {
                    if (d.fileSocket == null && !d.userCancelled && !d.userPaused && !"Finished".equals(d.status)) {
                        if (d.transferToken != null) mTransfersByToken.remove(transferKey(d.username, d.transferToken), d);
                        d.transferToken = null; d.status = "Denied: " + reason;
                    }
                }
                break;
            }
        }
    }

    private void parseFileSearchResult(String senderUsername, byte[] decompressed) {
        try {
            ByteBuffer buf = ByteBuffer.wrap(decompressed).order(ByteOrder.LITTLE_ENDIAN);
            String user = readStr(buf);
            if (!validPeerUsername(user) || !senderUsername.equalsIgnoreCase(user)) return;
            user = senderUsername;

            int token = buf.getInt();
            int nbFiles = buf.getInt();
            if (nbFiles <= 0 || nbFiles > 10000) return;

            List<SlskResult> targetList = mSearchResults.get(token);
            if (targetList == null || !"pending".equals(mSearchStates.get(token)) || targetList.size() >= MAX_RESULTS_PER_SEARCH) {
                return;
            }

            List<SlskResult> batch = new ArrayList<>(Math.min(nbFiles, 128));

            for (int i = 0; i < nbFiles; i++) {
                if (buf.remaining() < 17) break;
                buf.get(); // code 1
                String filePath = readStr(buf);
                if (buf.remaining() < 12) break;
                long fileSize = buf.getLong();
                if ((fileSize >>> 32) == 0xFFFFFFFFL) {
                    fileSize &= 0xFFFFFFFFL;
                }
                String ext = readStr(buf); // ext (legacy)
                if (buf.remaining() < 4) break;
                int nbAttrib = buf.getInt();
                if (nbAttrib < 0 || nbAttrib > 64 || buf.remaining() < nbAttrib * 8) break;

                Map<Integer, Integer> attribs = new HashMap<>();
                for (int a = 0; a < nbAttrib; a++) {
                    int attrId = buf.getInt();
                    int attrVal = buf.getInt();
                    attribs.put(attrId, attrVal);
                }

                String normPath = filePath.replace('\\', '/');
                String[] parts = normPath.split("/");
                String filename = parts.length > 0 ? parts[parts.length - 1] : filePath;

                int dot = filename.lastIndexOf('.');
                String resolvedExt = (dot >= 0 && dot < filename.length() - 1)
                        ? filename.substring(dot + 1).toLowerCase(Locale.ROOT)
                        : (ext != null && !ext.isEmpty() ? ext.toLowerCase(Locale.ROOT) : "");

                if (fileSize <= 0 || fileSize > 20L*1024*1024*1024 || filePath.length()>4096 || !AUDIO_EXTENSIONS.contains(resolvedExt)) {
                    continue;
                }

                boolean isLossless = Arrays.asList("flac", "wav", "alac", "aiff", "aif", "ape", "wv", "dsf", "dff").contains(resolvedExt);

                // Soulseek FileAttribute IDs: 0=bitrate, 1=duration, 2=vbr, 4=sampleRate, 5=bitDepth
                Integer bitrate = attribs.get(0);
                String bitrateSource = bitrate != null && bitrate > 0 ? "reported" : "unknown";
                if ("unknown".equals(bitrateSource)) bitrate = null;
                Integer duration = attribs.get(1);
                Integer sampleRate = attribs.containsKey(4) ? attribs.get(4) : attribs.get(3);
                Integer bitDepth = attribs.containsKey(5) ? attribs.get(5) : null;

                if ((bitrate == null || bitrate <= 0) && fileSize > 0 && duration != null && duration > 0) {
                    int calc = (int) Math.round((fileSize * 8.0) / (duration * 1000.0));
                    if (calc >= 32 && calc <= 9216) {
                        bitrate = calc;
                        bitrateSource = "estimated";
                    }
                }

                String artistGuess = parts.length >= 3 ? parts[parts.length - 3] : (parts.length >= 2 ? parts[parts.length - 2] : "");
                String albumGuess = parts.length >= 2 ? parts[parts.length - 2] : "";

                SlskResult r = new SlskResult();
                r.username = user;
                r.filePath = filePath;
                r.filename = filename;
                r.extension = resolvedExt;
                r.size = fileSize;
                r.bitrate = bitrate;
                r.bitrateSource = bitrateSource;
                r.duration = duration;
                r.sampleRate = sampleRate;
                r.bitDepth = bitDepth;
                r.artistGuess = artistGuess;
                r.albumGuess = albumGuess;
                r.isLossless = isLossless;
                r.isHighBitrate = isLossless || (bitrate != null && bitrate >= 320);

                batch.add(r);
            }

            // Trailing peer state: uint8 freeulslots, uint32 ulspeed, uint32 inqueue
            int slots = buf.remaining() >= 1 ? (buf.get() & 0xFF) : 0;
            int speed = buf.remaining() >= 4 ? buf.getInt() : 0;
            int queueLength = buf.remaining() >= 4 ? buf.getInt() : 0;

            for (SlskResult r : batch) {
                r.freeSlots = slots >= 1;
                r.speed = Math.max(0, speed);
                r.queuePosition = Math.max(0, queueLength);
            }

            if (!batch.isEmpty()) {
                synchronized (targetList) {
                    if (!"pending".equals(mSearchStates.get(token))) return;
                    int room = MAX_RESULTS_PER_SEARCH - targetList.size();
                    if (room > 0) {
                        if (batch.size() <= room) {
                            targetList.addAll(batch);
                        } else {
                            targetList.addAll(batch.subList(0, room));
                        }
                    }
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "Parse search result error: " + e.getMessage());
        }
    }

    private byte[] inflateZlib(byte[] data, int offset, int length) {
        Inflater inflater = new Inflater();
        try {
            inflater.setInput(data, offset, length);
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            while (!inflater.finished()) {
                int count = inflater.inflate(buf);
                if (count <= 0) return null;
                if (baos.size() > 16 * 1024 * 1024 - count) return null;
                baos.write(buf, 0, count);
            }
            return baos.toByteArray();
        } catch (Exception e) {
            return null;
        } finally { inflater.end(); }
    }

    // =========================================================================
    // File Downloading Implementation
    // =========================================================================

    static String downloadIdentity(String username, String path) { return username.length() + ":" + username + path; }

    private boolean publicResult(String user, String path, long size) {
        for (List<SlskResult> entries : mSearchResults.values()) synchronized(entries) {
            for (SlskResult result : entries) if (result.size==size && user.equals(result.username) && path.equals(result.filePath)) return true;
        }
        return false;
    }

    public synchronized DownloadTransfer enqueueDownload(String username, String virtualPath, long size) {
        if (!mIsConnected) throw new IllegalStateException("Connect to Soulseek first");
        if (username == null || username.isEmpty() || username.length() > 256 || username.matches(".*[\\p{Cntrl}].*") || virtualPath == null || virtualPath.length() > 4096 || size <= 0 || size > 20L * 1024 * 1024 * 1024) throw new IllegalArgumentException("Invalid transfer metadata");
        if (mTransfers.size() >= 1000) throw new IllegalStateException("Transfer queue is full");
        final String transferId = downloadIdentity(username, virtualPath);
        DownloadTransfer existing = mTransfers.get(transferId);
        if (existing != null) {
            return existing;
        }

        String normPath = virtualPath.replace('\\', '/');
        String[] parts = normPath.split("/");
        String filename = parts.length > 0 ? parts[parts.length - 1] : "track.mp3";

        if (filename.isEmpty() || filename.equals(".") || filename.equals("..") || filename.length() > 180 || filename.matches(".*[\\p{Cntrl}:*?\"<>|].*") || filename.startsWith(".") || filename.endsWith(".") || filename.endsWith(" ")) throw new IllegalArgumentException("Unsafe peer filename");
        int dot = filename.lastIndexOf('.');
        if(dot < 0 || !AUDIO_EXTENSIONS.contains(filename.substring(dot+1).toLowerCase(Locale.ROOT))) throw new IllegalArgumentException("Only supported audio files can be downloaded");
        File root;
        File localFile;
        File partFile;
        try {
            root = new File(getDownloadsDir()).getCanonicalFile();
            if (!root.isDirectory() || !root.canWrite() || root.getUsableSpace() < size) throw new IOException("Download folder unavailable or insufficient disk space");
            String unique = java.util.UUID.randomUUID().toString().substring(0,8);
            String safeName = filename.substring(0,dot) + "-" + unique + filename.substring(dot);
            localFile = new File(root,safeName).getCanonicalFile();
            partFile = new File(root,safeName + ".part").getCanonicalFile();
            if (!root.equals(localFile.getParentFile()) || !root.equals(partFile.getParentFile()) || localFile.exists() || partFile.exists()) throw new IOException("Unsafe destination");
        } catch(IOException e) { throw new IllegalArgumentException("Cannot reserve download destination",e); }

        DownloadTransfer transfer = new DownloadTransfer();
        transfer.id = transferId;
        transfer.username = username;
        transfer.virtualPath = virtualPath;
        transfer.filename = filename;
        transfer.size = size;
        transfer.localFilePath = localFile.getAbsolutePath();
        transfer.partFilePath = partFile.getAbsolutePath();
        transfer.status = "Queued";
        transfer.startTime = System.currentTimeMillis();

        mTransfers.put(transferId, transfer);

        scheduleDownload(transfer);
        return transfer;
    }

    private boolean ownsAttempt(DownloadTransfer transfer, long attempt) {
        return mIsConnected && transfer.attemptGeneration == attempt && !transfer.userPaused && !transfer.userCancelled && mTransfers.get(transfer.id) == transfer;
    }

    private boolean scheduleDownload(DownloadTransfer transfer) {
        synchronized (transfer) {
            final long attempt = ++transfer.attemptGeneration;
            transfer.queuePosition=0;transfer.speed=0;transfer.lastQueueReplyNanos=0;
            try { mExecutor.execute(() -> initiatePeerDownload(transfer, attempt));
                mScheduler.schedule(() -> { synchronized(transfer){
                    if(ownsAttempt(transfer,attempt)&&transfer.queueSentAttempt!=attempt&&transfer.fileSocket==null&&transfer.transferToken==null&&("Queued".equals(transfer.status)||"Connecting".equals(transfer.status))){
                        ++transfer.attemptGeneration;transfer.status="Error: connection attempt timed out; retry download";transfer.speed=0;
                    }
                }},60,TimeUnit.SECONDS);return true; }
            catch (java.util.concurrent.RejectedExecutionException busy) { transfer.status = "Busy: retry download"; return false; }
        }
    }

    private void initiatePeerDownload(DownloadTransfer transfer, long attempt) {
        if (!ownsAttempt(transfer, attempt) || transfer.fileSocket != null) return;
        try {
            synchronized (transfer) {
                if (!ownsAttempt(transfer, attempt) || !"Queued".equals(transfer.status)) return;
                transfer.status = "Connecting";
            }
            // 1. Resolve peer address
            PeerAddr addr = mPeerAddresses.get(transfer.username);
            if (addr == null || System.currentTimeMillis() - addr.timestamp > 300000) {
                requestPeerAddress(transfer.username);
                synchronized (mPeerAddresses) {
                    mPeerAddresses.wait(3000);
                }
                addr = mPeerAddresses.get(transfer.username);
            }

            // Generate transfer token
            byte[] tokBytes = new byte[4];
            mRandom.nextBytes(tokBytes);
            String tokenHex = bytesToHex(tokBytes);
            // This token is for connection negotiation, not an authorized file transfer.

            // Connect to peer directly if possible
            PeerConnection peerConn = mActivePeers.get(transfer.username);
            if(peerConn!=null&&peerConn.socket.isClosed()){mActivePeers.remove(transfer.username,peerConn);peerConn=null;}
            if (peerConn == null && addr != null && addr.port > 0) {
                peerConn = dialDirectPeerConnection(transfer.username, addr.host, addr.port);
            }

            if (!ownsAttempt(transfer, attempt)) return;
            if (peerConn != null) {
                sendQueueUploadMessages(peerConn, transfer, attempt);
            } else {
                // Ask server to relay ConnectToPeer (Code 18)
                final long generation = mConnectionGeneration;
                if (!rememberIndirectPeer(tokenHex, transfer.username, generation)) throw new IOException("Indirect connection request limit reached");
                final IndirectPeer request = mIndirectPeers.get(tokenHex);
                if (request == null || !sendServerConnectToPeer(transfer.username, tokenHex, "P", generation)) {
                    if (request != null) mIndirectPeers.remove(tokenHex, request);
                    throw new IOException("Cannot request indirect peer connection");
                }
                mScheduler.schedule(() -> {
                    mIndirectPeers.remove(tokenHex, request);
                    synchronized (transfer) {
                        if (ownsAttempt(transfer, attempt) && generation == mConnectionGeneration && transfer.queueSentAttempt != attempt && "Connecting".equals(transfer.status)) transfer.status = "Error: peer unreachable; retry download";
                    }
                }, INDIRECT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            }
        } catch (Exception e) {
            Log.w(TAG, "Initiate peer download error: " + e.getMessage());
            synchronized (transfer) { if (ownsAttempt(transfer, attempt) && "Connecting".equals(transfer.status)) transfer.status = "Error: " + e.getMessage(); }
        }
    }

    private void requestPeerAddress(String username) {
        try {
            byte[] uBytes = username.getBytes(StandardCharsets.UTF_8);
            ByteBuffer buf = ByteBuffer.allocate(4 + 4 + 4 + uBytes.length).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(4 + 4 + uBytes.length);
            buf.putInt(3); // code 3: GetPeerAddress
            buf.putInt(uBytes.length);
            buf.put(uBytes);
            writeServer(buf.array());
        } catch (Exception ignored) {}
    }

    private boolean sendServerConnectToPeer(String username, String tokenHex, String type, long generation) {
        try {
            byte[] tokBytes = hexToBytes(tokenHex);
            byte[] uBytes = username.getBytes(StandardCharsets.UTF_8);
            byte[] tBytes = type.getBytes(StandardCharsets.UTF_8);

            int pLen = 4 + 4 + 4 + uBytes.length + 4 + tBytes.length;
            ByteBuffer buf = ByteBuffer.allocate(4 + pLen).order(ByteOrder.LITTLE_ENDIAN);
            buf.putInt(pLen);
            buf.putInt(18); // code 18
            buf.put(tokBytes);
            buf.putInt(uBytes.length);
            buf.put(uBytes);
            buf.putInt(tBytes.length);
            buf.put(tBytes);
            synchronized (mServerWriteLock) {
                if (generation != mConnectionGeneration || !mIsConnected || mServerOut == null) return false;
                mServerOut.write(buf.array()); mServerOut.flush();
            }
            return true;
        } catch (Exception ignored) { return false; }
    }

    public JSONObject getTransfersJson() {
        JSONObject root = new JSONObject();
        try {
            JSONArray arr = new JSONArray();
            for (DownloadTransfer d : mTransfers.values()) {
                JSONObject item = new JSONObject();
                item.put("id", d.id);
                item.put("username", d.username);
                item.put("virtualPath", d.virtualPath);
                item.put("filename", d.filename);
                item.put("size", d.size);
                item.put("sizeFormatted", formatSizeHuman(d.size));
                item.put("speed", d.speed);
                item.put("speedFormatted", formatSpeedHuman(d.speed));
                item.put("status", d.status);
                item.put("progress", (double) d.progressPct);
                item.put("queuePosition", d.queuePosition);
                item.put("isFinished", "Finished".equals(d.status));
                item.put("localFile", d.localFilePath);
                item.put("partFile", d.partFilePath);
                item.put("bytesDownloaded", d.bytesDownloaded);
                item.put("fileExists", new File(d.localFilePath).exists());
                arr.put(item);
            }
            root.put("ok", true);
            root.put("count", arr.length());
            root.put("items", arr);
        } catch (Exception e) {
            try {
                root.put("ok", false);
                root.put("items", new JSONArray());
            } catch (Exception ignored) {}
        }
        return root;
    }

    // =========================================================================
    // REST API Dispatcher (Serving WebView fetch calls)
    // =========================================================================

    private static String actionFailure(String reason) {
        try { return new JSONObject().put("ok", false).put("error", reason).toString(); }
        catch (Exception ignored) { return "{\"ok\":false}"; }
    }

    private static boolean retryable(DownloadTransfer d) {
        return !d.userCancelled && (d.userPaused || d.status.startsWith("Error") || d.status.startsWith("Denied") || d.status.startsWith("Busy"));
    }

    // Exact ID only; a successful response means the state transition was accepted,
    // not that a remote peer has completed the requested transfer.
    String transferAction(String action, String id) {
        DownloadTransfer d = mTransfers.get(id);
        if (d == null) return actionFailure("Unknown transfer");
        synchronized (d) {
            if (mTransfers.get(id) != d) return actionFailure("Transfer no longer exists");
            boolean finished = "Finished".equals(d.status);
            switch (action) {
                case "pause_download":
                    if (finished || d.userCancelled) return actionFailure("Transfer cannot be paused");
                    d.attemptGeneration++; d.userPaused = true; d.status = "Paused";
                    if (d.fileSocket == null && d.transferToken != null) { mTransfersByToken.remove(transferKey(d.username, d.transferToken), d); d.transferToken = null; }
                    try { if (d.fileSocket != null) d.fileSocket.close(); } catch (IOException ignored) {}
                    break;
                case "resume_download":
                    if (!mIsConnected || !retryable(d) || d.fileSocket != null) return actionFailure("Transfer cannot be resumed yet");
                    if (d.transferToken != null) mTransfersByToken.remove(transferKey(d.username, d.transferToken), d);
                    d.transferToken = null; d.userPaused = false; d.status = "Queued";
                    if (!scheduleDownload(d)) return actionFailure("Transfer queue busy");
                    break;
                case "clear_download":
                    if (d.fileSocket != null || !(finished || d.userCancelled || retryable(d))) return actionFailure("Active transfer cannot be cleared");
                    // Fall through to exact record removal. Do not delete local files.
                case "cancel_download":
                    if (!finished) { d.attemptGeneration++; d.userCancelled = true; d.status = "Cancelled"; }
                    mTransfers.remove(id, d);
                    if (d.transferToken != null) mTransfersByToken.remove(transferKey(d.username, d.transferToken), d);
                    if (d.fileSocket == null) d.transferToken = null;
                    try { if (d.fileSocket != null) d.fileSocket.close(); } catch (IOException ignored) {}
                    break;
                default: return actionFailure("Unsupported transfer action");
            }
            return "{\"ok\":true}";
        }
    }

    public String dispatchApi(String action,String bodyJson,String queryString){return dispatchApi(action,bodyJson,queryString,()->true);}
    String dispatchApi(String action, String bodyJson, String queryString, java.util.function.BooleanSupplier allowed) {
        if (action == null) action = "status";
        Map<String, String> queryParams = parseQueryString(queryString);

        try {
            switch (action.toLowerCase(Locale.ROOT)) {
                case "status": {
                    JSONObject obj = new JSONObject();
                    obj.put("ok", true);
                    obj.put("status", mIsConnected ? "online" : "offline");
                    obj.put("connected", mIsConnected);
                    obj.put("connecting", mIsConnecting);
                    obj.put("powered_on", mIsConnected || mIsConnecting);
                    obj.put("login_username", !mCurrentUsername.isEmpty() ? mCurrentUsername : "Not logged in");
                    obj.put("login_status", mIsConnected ? 2 : (mIsConnecting ? 1 : 0));
                    obj.put("has_credentials", !mCurrentUsername.isEmpty() && !mCurrentPassword.isEmpty());
                    obj.put("downloads_dir", getDownloadsDir());
                    obj.put("shared_dir", getSharedDir());
                    obj.put("uploads_total",uploadCount());
                    obj.put("uploads_completed",mUploadCompleted.get());
                    obj.put("uploads_supported",true);
                    obj.put("share_state",mShare==null?"disabled":(mIsConnected?"ready":"offline"));
                    obj.put("shared_files",mShare==null?0:mShare.entries.size());
                    obj.put("downloads_total", mTransfers.size());
                    obj.put("error", mLastError);
                    obj.put("daemon_running", true);
                    obj.put("daemon_type", "embedded-native");
                    return obj.toString();
                }

                case "login": {
                    String user = "";
                    String pass = "";
                    String dDir = "";
                    String sDir = "";
                    if (bodyJson != null && !bodyJson.trim().isEmpty() && bodyJson.trim().startsWith("{")) {
                        JSONObject body = new JSONObject(bodyJson);
                        user = body.optString("username", "");
                        pass = body.optString("password", "");
                        dDir = body.optString("downloads_dir", "");
                        sDir = body.optString("shared_dir", "");
                    }
                    if (user.isEmpty() && queryParams.containsKey("username")) {
                        user = queryParams.get("username");
                        pass = ""; // credentials must arrive through the local bridge body, not a URL
                    }
                    if (user.isEmpty()) user = mCurrentUsername;
                    if (pass.isEmpty() && user.equals(mCurrentUsername)) pass = mCurrentPassword;
                    if (!dDir.isEmpty()) setDownloadsDir(dDir);
                    if (!sDir.isEmpty()) setSharedDir(sDir);

                    if (user.isEmpty()) {
                        return "{\"ok\": false, \"error\": \"Username and password are required.\"}";
                    }

                    boolean ok = connect(user.trim(), pass != null ? pass : "",allowed);
                    JSONObject resp = new JSONObject();
                    resp.put("ok", ok);
                    resp.put("success", ok);
                    resp.put("username", user);
                    resp.put("connected", ok);
                    if (!ok) {
                        resp.put("error", mLastError != null ? mLastError : "Authentication failed");
                        resp.put("reason", "auth_failed");
                    }
                    return resp.toString();
                }

                case "account": {
                    if (bodyJson != null && !bodyJson.trim().isEmpty() && bodyJson.trim().startsWith("{")) {
                        JSONObject body = new JSONObject(bodyJson);
                        String user = body.optString("username", "");
                        String pass = body.optString("password", "");
                        String dDir = body.optString("downloads_dir", "");
                        String sDir = body.optString("shared_dir", "");

                        if (!dDir.isEmpty()) setDownloadsDir(dDir);
                        if (!sDir.isEmpty()) setSharedDir(sDir);

                        if (!user.isEmpty()) {
                            if (pass.isEmpty() && user.equals(mCurrentUsername)) pass = mCurrentPassword;
                            boolean ok = connect(user.trim(), pass,allowed);
                            JSONObject resp = new JSONObject();
                            resp.put("ok", ok);
                            resp.put("success", ok);
                            resp.put("username", user);
                            resp.put("connected", ok);
                            if (!ok) {
                                resp.put("error", mLastError != null ? mLastError : "Authentication failed");
                                resp.put("reason", "auth_failed");
                            }
                            return resp.toString();
                        }
                    }

                    // GET account info
                    JSONObject acc = new JSONObject();
                    acc.put("ok", true);
                    acc.put("username", mCurrentUsername);
                    acc.put("hasPassword", !mCurrentPassword.isEmpty());
                    acc.put("connected", mIsConnected);
                    acc.put("connecting", mIsConnecting);
                    acc.put("powered_on", mIsConnected || mIsConnecting);
                    acc.put("downloads_dir", getDownloadsDir());
                    acc.put("shared_dir", getSharedDir());
                    acc.put("error", mLastError);
                    return acc.toString();
                }

                case "power": {
                    JSONObject body = new JSONObject(bodyJson != null && !bodyJson.isEmpty() ? bodyJson : "{}");
                    String state = body.optString("state", "").toLowerCase(Locale.ROOT);
                    JSONObject resp = new JSONObject();
                    if ("off".equals(state)) {
                        disconnect();
                        resp.put("ok", true);
                        resp.put("powered_on", false);
                        resp.put("connected", false);
                    } else {
                        boolean ok = connect(mCurrentUsername, mCurrentPassword,allowed);
                        resp.put("ok", ok);
                        resp.put("powered_on", ok);
                        resp.put("connected", ok);
                        resp.put("username", mCurrentUsername);
                        if (!ok) resp.put("error", mLastError != null ? mLastError : "Enter your Soulseek username and password.");
                    }
                    return resp.toString();
                }

                case "logout": {
                    logout();
                    return "{\"ok\": true, \"success\": true}";
                }

                case "directory":
                case "config/directory": {
                    JSONObject body = new JSONObject(bodyJson != null && !bodyJson.isEmpty() ? bodyJson : "{}");
                    String dir = body.optString("directory", body.optString("downloads_dir", ""));
                    if(body.optBoolean("reset",false)) mPrefs.edit().remove("slsk_downloads_dir").apply();
                    else setDownloadsDir(dir);
                    JSONObject resp = new JSONObject();
                    resp.put("ok", true);
                    resp.put("downloads_dir", getDownloadsDir());
                    return resp.toString();
                }

                case "shared_directory":
                case "config/shared_directory": {
                    JSONObject body = new JSONObject(bodyJson != null && !bodyJson.isEmpty() ? bodyJson : "{}");
                    String dir = body.optString("directory", body.optString("shared_dir", ""));
                    if(!dir.isEmpty())return "{\"ok\":false,\"error\":\"Use Android folder picker to authorize sharing\"}";
                    setSharedDir(dir);
                    JSONObject resp = new JSONObject();
                    resp.put("ok", true);
                    resp.put("shared_dir", getSharedDir());
                    return resp.toString();
                }

                case "search": {
                    JSONObject body = new JSONObject(bodyJson != null && !bodyJson.isEmpty() && bodyJson.trim().startsWith("{") ? bodyJson : "{}");
                    String q = body.optString("query", "");
                    if (q.isEmpty()) q = body.optString("req", "");
                    if (q.isEmpty()) q = body.optString("q", "");
                    if (q.isEmpty() && queryParams.containsKey("query")) q = queryParams.get("query");
                    if (q.isEmpty() && queryParams.containsKey("req")) q = queryParams.get("req");
                    if (q.isEmpty() && queryParams.containsKey("q")) q = queryParams.get("q");

                    JSONObject resp = new JSONObject();
                    if (q == null || q.trim().isEmpty()) {
                        resp.put("ok", false);
                        resp.put("message", "Search query is required.");
                        return resp.toString();
                    }
                    int token = search(q.trim());
                    resp.put("ok", token != 0);
                    if (token == 0) resp.put("message", "Search unavailable or invalid query");
                    resp.put("token", token);
                    return resp.toString();
                }

                case "results": {
                    int token = 0;
                    try { token = Integer.parseInt(queryParams.get("token")); } catch (Exception ignored) {}
                    int limit = 150;
                    try { limit = Integer.parseInt(queryParams.get("limit")); } catch (Exception ignored) {}
                    int offset = 0;
                    try { offset = Integer.parseInt(queryParams.get("offset")); } catch (Exception ignored) {}

                    return getResultsJson(token, limit, offset).toString();
                }

                case "download": {
                    JSONObject body = new JSONObject(bodyJson != null && !bodyJson.isEmpty() ? bodyJson : "{}");
                    JSONObject resp = new JSONObject();
                    if (body.has("items")) {
                        JSONArray items = body.getJSONArray("items");
                        for (int i = 0; i < items.length(); i++) {
                            JSONObject it = items.getJSONObject(i);
                            if (!publicResult(it.optString("username"), it.optString("virtual_path"), it.optLong("size",0))) throw new IllegalArgumentException("Search result unavailable");
                            enqueueDownload(it.optString("username"), it.optString("virtual_path"), it.optLong("size", 0));
                        }
                        resp.put("ok", true);
                        resp.put("queued", true);
                        resp.put("count", items.length());
                        return resp.toString();
                    } else {
                        String user = body.optString("username");
                        String vPath = body.optString("virtual_path");
                        long size = body.optLong("size", 0);
                        if (!user.isEmpty() && !vPath.isEmpty()) {
                            if (!publicResult(user,vPath,size)) throw new IllegalArgumentException("Search result unavailable");
                            DownloadTransfer t = enqueueDownload(user, vPath, size);
                            resp.put("ok", true);
                            resp.put("queued", true);
                            resp.put("id", t.id);
                            resp.put("status", t.status);
                            return resp.toString();
                        }
                    }
                    resp.put("ok", false);
                    resp.put("message", "Missing username or virtual_path");
                    return resp.toString();
                }

                case "transfers": {
                    return getTransfersJson().toString();
                }

                case "pause_download":
                case "resume_download":
                case "cancel_download":
                case "clear_download": {
                    JSONObject body = new JSONObject(bodyJson != null && !bodyJson.isEmpty() ? bodyJson : "{}");
                    return transferAction(action.toLowerCase(Locale.ROOT), body.optString("id"));
                }
                case "resume_all": {
                    if (!mIsConnected) return actionFailure("Not connected");
                    int resumed = 0, failed = 0;
                    for (DownloadTransfer d : mTransfers.values()) {
                        if (!retryable(d)) continue;
                        if (transferAction("resume_download", d.id).contains("\"ok\":true")) resumed++; else failed++;
                    }
                    return new JSONObject().put("ok", failed == 0).put("resumed", resumed).put("failed", failed).toString();
                }

                case "uploads": {
                    return "{\"ok\": true, \"count\": 0, \"uploads\": []}";
                }

                case "start_daemon": {
                    return "{\"ok\": true, \"status\": \"running\"}";
                }

                default: {
                    JSONObject resp = new JSONObject();
                    resp.put("ok", false);
                    resp.put("message", "Unsupported action: " + action);
                    return resp.toString();
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "API error on action " + action + ": " + e.getMessage());
            try {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", e.getMessage() != null ? e.getMessage() : "Internal Soulseek error");
                return err.toString();
            } catch (Exception ignored) {
                return "{\"ok\": false, \"error\": \"Internal Soulseek error\"}";
            }
        }
    }

    // =========================================================================
    // Utilities
    // =========================================================================

    private static int readExact(InputStream in, byte[] target) throws IOException {
        int total = 0;
        while (total < target.length) {
            int r = in.read(target, total, target.length - total);
            if (r == -1) break;
            total += r;
        }
        return total;
    }

    private static boolean validPeerUsername(String value){return value!=null&&!value.isEmpty()&&value.length()<=256&&!value.matches(".*[\\p{Cntrl}].*");}

    private static String readStr(ByteBuffer buf) {
        if (buf.remaining() < 4) throw new IllegalArgumentException("Truncated peer string");
        int len = buf.getInt();
        if (len == 0) return "";
        if (len < 0 || len > 65536 || buf.remaining() < len) throw new IllegalArgumentException("Invalid peer string length");
        byte[] bytes = new byte[len];
        buf.get(bytes);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static String bytesToHex(byte[] bytes) {
        if (bytes == null) return "";
        StringBuilder sb = new StringBuilder();
        for (byte b : bytes) sb.append(String.format("%02x", b & 0xFF));
        return sb.toString();
    }

    private static byte[] hexToBytes(String hex) {
        if (hex == null || hex.isEmpty()) return new byte[4];
        int len = hex.length();
        byte[] data = new byte[len / 2];
        for (int i = 0; i < len; i += 2) {
            data[i / 2] = (byte) ((Character.digit(hex.charAt(i), 16) << 4)
                                 + Character.digit(hex.charAt(i+1), 16));
        }
        return data;
    }

    private static Map<String, String> parseQueryString(String query) {
        Map<String, String> map = new HashMap<>();
        if (query == null || query.isEmpty()) return map;
        if (query.startsWith("?")) query = query.substring(1);
        String[] pairs = query.split("&");
        for (String pair : pairs) {
            int idx = pair.indexOf("=");
            try {
                if (idx > 0) {
                    map.put(java.net.URLDecoder.decode(pair.substring(0, idx), "UTF-8"),
                            java.net.URLDecoder.decode(pair.substring(idx + 1), "UTF-8"));
                } else if (!pair.isEmpty()) {
                    map.put(java.net.URLDecoder.decode(pair, "UTF-8"), "");
                }
            } catch (Exception ignored) {}
        }
        return map;
    }

    private static String formatSizeHuman(long bytes) {
        if (bytes < 1024) return bytes + " B";
        int exp = (int) (Math.log(bytes) / Math.log(1024));
        char pre = "KMGTPE".charAt(exp - 1);
        return String.format(Locale.ROOT, "%.1f %cB", bytes / Math.pow(1024, exp), pre);
    }

    private static String formatSpeedHuman(int bytesPerSec) {
        if (bytesPerSec <= 0) return "0 KB/s";
        if (bytesPerSec < 1024 * 1024) {
            return String.format(Locale.ROOT, "%.1f KB/s", bytesPerSec / 1024.0);
        }
        return String.format(Locale.ROOT, "%.1f MB/s", bytesPerSec / (1024.0 * 1024.0));
    }
}
