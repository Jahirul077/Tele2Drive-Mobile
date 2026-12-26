package com.dimzfrantic.tele2drive.mobile;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.util.Base64;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONException;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(
    name = "MediaBackup",
    permissions = {
        @Permission(alias = "images", strings = { Manifest.permission.READ_MEDIA_IMAGES }),
        @Permission(alias = "videos", strings = { Manifest.permission.READ_MEDIA_VIDEO }),
        @Permission(alias = "storage", strings = { Manifest.permission.READ_EXTERNAL_STORAGE }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class MediaBackupPlugin extends Plugin {

    private final ExecutorService executor = Executors.newFixedThreadPool(3);
    private final Map<String, InputStream> openStreams = new ConcurrentHashMap<>();

    @Override
    protected void handleOnDestroy() {
        for (InputStream is : openStreams.values()) {
            try { is.close(); } catch (Exception ignored) {}
        }
        openStreams.clear();
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private boolean hasMediaPermission() {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            boolean img = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED;
            boolean vid = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED;
            if (img || vid) return true;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                return ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) == PackageManager.PERMISSION_GRANTED;
            }
            return false;
        }
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasPartialOnly() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            Context ctx = getContext();
            boolean img = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED;
            boolean partial = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) == PackageManager.PERMISSION_GRANTED;
            return !img && partial;
        }
        return false;
    }

    private JSObject networkState() {
        JSObject net = new JSObject();
        boolean connected = false;
        boolean isWifi = false;
        try {
            ConnectivityManager cm = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    Network active = cm.getActiveNetwork();
                    if (active != null) {
                        NetworkCapabilities caps = cm.getNetworkCapabilities(active);
                        if (caps != null) {
                            connected = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
                            isWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                                || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET);
                        }
                    }
                } else {
                    android.net.NetworkInfo info = cm.getActiveNetworkInfo();
                    if (info != null && info.isConnected()) {
                        connected = true;
                        isWifi = info.getType() == ConnectivityManager.TYPE_WIFI;
                    }
                }
            }
        } catch (Exception ignored) {}
        net.put("connected", connected);
        net.put("isWifi", isWifi);
        return net;
    }

    @PluginMethod
    public void checkStatus(PluginCall call) {
        JSObject ret = networkState();
        ret.put("granted", hasMediaPermission());
        ret.put("partial", hasPartialOnly());
        call.resolve(ret);
    }

    @PluginMethod
    public void getNetworkInfo(PluginCall call) {
        call.resolve(networkState());
    }

    @PluginMethod
    public void requestMediaPermissions(PluginCall call) {
        if (hasMediaPermission()) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            ret.put("partial", hasPartialOnly());
            call.resolve(ret);
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestPermissionForAliases(new String[]{ "images", "videos" }, call, "mediaPermCallback");
        } else {
            requestPermissionForAlias("storage", call, "mediaPermCallback");
        }
    }

    @PermissionCallback
    private void mediaPermCallback(PluginCall call) {
        JSObject ret = new JSObject();
        boolean granted = hasMediaPermission();
        if (!granted) {
            granted = getPermissionState("images") == PermissionState.GRANTED
                || getPermissionState("storage") == PermissionState.GRANTED;
        }
        ret.put("granted", granted);
        ret.put("partial", hasPartialOnly());
        call.resolve(ret);
    }

    private static class AlbumInfo {
        String id;
        String name;
        int count;
        long latest;
    }

    @PluginMethod
    public void listAlbums(PluginCall call) {
        if (!hasMediaPermission()) {
            call.reject("Media permission not granted", "PERMISSION_DENIED");
            return;
        }
        final boolean includeVideos = Boolean.TRUE.equals(call.getBoolean("includeVideos", false));
        executor.execute(() -> {
            Map<String, AlbumInfo> map = new HashMap<>();
            ContentResolver cr = getContext().getContentResolver();
            scanAlbumsFromUri(cr, MediaStore.Images.Media.EXTERNAL_CONTENT_URI, map);
            if (includeVideos) {
                scanAlbumsFromUri(cr, MediaStore.Video.Media.EXTERNAL_CONTENT_URI, map);
            }
            List<AlbumInfo> list = new ArrayList<>(map.values());
            Collections.sort(list, (a, b) -> {
                boolean aCam = "camera".equalsIgnoreCase(a.name);
                boolean bCam = "camera".equalsIgnoreCase(b.name);
                if (aCam != bCam) return aCam ? -1 : 1;
                return Integer.compare(b.count, a.count);
            });
            JSArray arr = new JSArray();
            for (AlbumInfo a : list) {
                JSObject obj = new JSObject();
                obj.put("id", a.id);
                obj.put("name", a.name);
                obj.put("count", a.count);
                obj.put("latestDate", a.latest);
                arr.put(obj);
            }
            JSObject ret = new JSObject();
            ret.put("albums", arr);
            call.resolve(ret);
        });
    }

    private void scanAlbumsFromUri(ContentResolver cr, Uri contentUri, Map<String, AlbumInfo> map) {
        String[] projection = new String[]{
            MediaStore.MediaColumns.BUCKET_ID,
            MediaStore.MediaColumns.BUCKET_DISPLAY_NAME,
            MediaStore.MediaColumns.DATE_MODIFIED
        };
        try (Cursor cursor = cr.query(contentUri, projection, null, null, null)) {
            if (cursor == null) return;
            int idCol = cursor.getColumnIndex(MediaStore.MediaColumns.BUCKET_ID);
            int nameCol = cursor.getColumnIndex(MediaStore.MediaColumns.BUCKET_DISPLAY_NAME);
            int dateCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_MODIFIED);
            while (cursor.moveToNext()) {
                String id = idCol >= 0 ? cursor.getString(idCol) : null;
                if (id == null || id.isEmpty()) continue;
                String name = nameCol >= 0 ? cursor.getString(nameCol) : null;
                if (name == null || name.isEmpty()) name = "Other";
                long dt = dateCol >= 0 ? cursor.getLong(dateCol) * 1000L : 0L;
                AlbumInfo info = map.get(id);
                if (info == null) {
                    info = new AlbumInfo();
                    info.id = id;
                    info.name = name;
                    info.count = 0;
                    info.latest = dt;
                    map.put(id, info);
                }
                info.count++;
                if (dt > info.latest) info.latest = dt;
            }
        } catch (Exception ignored) {}
    }

    private static class MediaItem {
        long id;
        String uri;
        String name;
        String mime;
        long size;
        long dateModified;
        String album;
        boolean isVideo;
    }

    @PluginMethod
    public void listMedia(PluginCall call) {
        if (!hasMediaPermission()) {
            call.reject("Media permission not granted", "PERMISSION_DENIED");
            return;
        }
        final boolean includeVideos = Boolean.TRUE.equals(call.getBoolean("includeVideos", false));
        final int perAlbumLimit = call.getInt("perAlbumLimit", 1500);
        final Set<String> albumFilter = new HashSet<>();
        JSArray idsArr = call.getArray("albumIds");
        if (idsArr != null) {
            for (int i = 0; i < idsArr.length(); i++) {
                try {
                    String s = idsArr.getString(i);
                    if (s != null && !s.isEmpty()) albumFilter.add(s);
                } catch (JSONException ignored) {}
            }
        }
        if (albumFilter.isEmpty()) {
            JSObject ret = new JSObject();
            ret.put("items", new JSArray());
            call.resolve(ret);
            return;
        }

        executor.execute(() -> {
            List<MediaItem> items = new ArrayList<>();
            ContentResolver cr = getContext().getContentResolver();
            scanMediaFromUri(cr, MediaStore.Images.Media.EXTERNAL_CONTENT_URI, false, albumFilter, items);
            if (includeVideos) {
                scanMediaFromUri(cr, MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true, albumFilter, items);
            }
            Collections.sort(items, (a, b) -> Long.compare(b.dateModified, a.dateModified));
            // Cap per-album instead of globally so a huge Camera folder never hides items in a newly added album!
            Map<String, Integer> perAlbumCount = new HashMap<>();
            JSArray arr = new JSArray();
            for (MediaItem it : items) {
                int used = perAlbumCount.containsKey(it.album) ? perAlbumCount.get(it.album) : 0;
                if (used >= perAlbumLimit) continue;
                perAlbumCount.put(it.album, used + 1);
                JSObject obj = new JSObject();
                obj.put("id", (it.isVideo ? "v_" : "i_") + it.id);
                obj.put("uri", it.uri);
                obj.put("name", it.name);
                obj.put("mime", it.mime);
                obj.put("size", it.size);
                obj.put("dateModified", it.dateModified);
                obj.put("album", it.album);
                obj.put("isVideo", it.isVideo);
                arr.put(obj);
            }
            JSObject ret = new JSObject();
            ret.put("items", arr);
            ret.put("total", items.size());
            call.resolve(ret);
        });
    }

    private void scanMediaFromUri(ContentResolver cr, Uri contentUri, boolean isVideo, Set<String> albumFilter, List<MediaItem> out) {
        String[] projection = new String[]{
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_MODIFIED,
            MediaStore.MediaColumns.BUCKET_ID,
            MediaStore.MediaColumns.BUCKET_DISPLAY_NAME
        };
        String sortOrder = MediaStore.MediaColumns.DATE_MODIFIED + " DESC";
        try (Cursor cursor = cr.query(contentUri, projection, null, null, sortOrder)) {
            if (cursor == null) return;
            int idCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns._ID);
            int nameCol = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME);
            int mimeCol = cursor.getColumnIndex(MediaStore.MediaColumns.MIME_TYPE);
            int sizeCol = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE);
            int dateCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_MODIFIED);
            int bIdCol = cursor.getColumnIndex(MediaStore.MediaColumns.BUCKET_ID);
            int bNameCol = cursor.getColumnIndex(MediaStore.MediaColumns.BUCKET_DISPLAY_NAME);
            while (cursor.moveToNext()) {
                String bId = bIdCol >= 0 ? cursor.getString(bIdCol) : null;
                if (bId == null || !albumFilter.contains(bId)) continue;
                long size = sizeCol >= 0 ? cursor.getLong(sizeCol) : 0L;
                if (size <= 0L) continue;
                long id = cursor.getLong(idCol);
                Uri itemUri = ContentUris.withAppendedId(contentUri, id);
                MediaItem it = new MediaItem();
                it.id = id;
                it.uri = itemUri.toString();
                it.name = nameCol >= 0 ? cursor.getString(nameCol) : null;
                if (it.name == null || it.name.isEmpty()) {
                    it.name = (isVideo ? "video_" : "photo_") + id + (isVideo ? ".mp4" : ".jpg");
                }
                it.mime = mimeCol >= 0 ? cursor.getString(mimeCol) : (isVideo ? "video/mp4" : "image/jpeg");
                it.size = size;
                it.dateModified = dateCol >= 0 ? cursor.getLong(dateCol) * 1000L : 0L;
                it.album = bNameCol >= 0 ? cursor.getString(bNameCol) : "Other";
                if (it.album == null || it.album.isEmpty()) it.album = "Other";
                it.isVideo = isVideo;
                out.add(it);
            }
        } catch (Exception ignored) {}
    }

    /**
     * Opens a single sequential InputStream for a MediaStore URI.
     * Avoids FileChannel.position() / Scoped Storage seek bugs that caused truncated/grey JPEGs.
     */
    @PluginMethod
    public void openStream(PluginCall call) {
        final String uriStr = call.getString("uri");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("Missing uri");
            return;
        }
        executor.execute(() -> {
            try {
                Uri uri = Uri.parse(uriStr);
                ContentResolver cr = getContext().getContentResolver();
                long statSize = -1L;
                try (ParcelFileDescriptor pfd = cr.openFileDescriptor(uri, "r")) {
                    if (pfd != null) statSize = pfd.getStatSize();
                } catch (Exception ignored) {}

                InputStream raw = cr.openInputStream(uri);
                if (raw == null) {
                    call.reject("Could not open media stream");
                    return;
                }
                BufferedInputStream bis = new BufferedInputStream(raw, 64 * 1024);
                String streamId = UUID.randomUUID().toString();
                openStreams.put(streamId, bis);
                JSObject ret = new JSObject();
                ret.put("streamId", streamId);
                ret.put("actualSize", statSize);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Failed to open stream: " + e.getMessage());
            }
        });
    }

    /** Reads up to `length` bytes sequentially from an open stream (exact fill until EOF). */
    @PluginMethod
    public void readNextChunk(PluginCall call) {
        final String streamId = call.getString("streamId");
        final int length = call.getInt("length", 512 * 1024);
        if (streamId == null || !openStreams.containsKey(streamId)) {
            call.reject("Stream not found");
            return;
        }
        executor.execute(() -> {
            InputStream is = openStreams.get(streamId);
            if (is == null) {
                call.reject("Stream closed");
                return;
            }
            try {
                byte[] buf = new byte[length];
                int totalRead = 0;
                while (totalRead < length) {
                    int n = is.read(buf, totalRead, length - totalRead);
                    if (n < 0) break;
                    totalRead += n;
                }
                boolean eof = totalRead < length;
                JSObject ret = new JSObject();
                ret.put("bytesRead", totalRead);
                ret.put("eof", eof);
                ret.put("data", totalRead > 0 ? Base64.encodeToString(buf, 0, totalRead, Base64.NO_WRAP) : "");
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Stream read failed: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void closeStream(PluginCall call) {
        String streamId = call.getString("streamId");
        if (streamId != null) {
            InputStream is = openStreams.remove(streamId);
            if (is != null) {
                try { is.close(); } catch (Exception ignored) {}
            }
        }
        call.resolve();
    }

    /**
     * Reads a small/medium local MediaStore image into memory (for instant 0ms lightbox preview
     * of photos already stored on this phone, capped at 25 MB).
     */
    @PluginMethod
    public void readUriBase64(PluginCall call) {
        final String uriStr = call.getString("uri");
        final int maxBytes = call.getInt("maxBytes", 25 * 1024 * 1024);
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("Missing uri");
            return;
        }
        executor.execute(() -> {
            try {
                Uri uri = Uri.parse(uriStr);
                try (InputStream is = getContext().getContentResolver().openInputStream(uri)) {
                    if (is == null) {
                        call.reject("File unavailable");
                        return;
                    }
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[32 * 1024];
                    int total = 0;
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        total += n;
                        if (total > maxBytes) {
                            call.reject("File exceeds preview limit");
                            return;
                        }
                        bos.write(buf, 0, n);
                    }
                    JSObject ret = new JSObject();
                    ret.put("size", total);
                    ret.put("data", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP));
                    call.resolve(ret);
                }
            } catch (Exception e) {
                call.reject("Could not read local media: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
    }

    @PermissionCallback
    private void notificationPermissionCallback(PluginCall call) {
        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void startBackgroundService(PluginCall call) {
        try {
            Context ctx = getContext();
            Intent intent = new Intent(ctx, BackupService.class);
            intent.setAction(BackupService.ACTION_START);
            intent.putExtra("title", call.getString("title", "MeghSilo Background Sync"));
            intent.putExtra("text", call.getString("text", "Syncing photos & videos..."));
            intent.putExtra("done", call.getInt("done", 0));
            intent.putExtra("total", call.getInt("total", 0));
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(intent);
            } else {
                ctx.startService(intent);
            }
            JSObject ret = new JSObject();
            ret.put("started", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Could not start background sync: " + e.getMessage());
        }
    }

    @PluginMethod
    public void updateBackgroundService(PluginCall call) {
        try {
            Context ctx = getContext();
            Intent intent = new Intent(ctx, BackupService.class);
            intent.setAction(BackupService.ACTION_UPDATE);
            intent.putExtra("title", call.getString("title", "MeghSilo Background Sync"));
            intent.putExtra("text", call.getString("text", "Syncing..."));
            intent.putExtra("done", call.getInt("done", 0));
            intent.putExtra("total", call.getInt("total", 0));
            ctx.startService(intent);
            call.resolve();
        } catch (Exception e) {
            call.resolve();
        }
    }

    @PluginMethod
    public void stopBackgroundService(PluginCall call) {
        try {
            Context ctx = getContext();
            Intent intent = new Intent(ctx, BackupService.class);
            intent.setAction(BackupService.ACTION_STOP);
            ctx.startService(intent);
            call.resolve();
        } catch (Exception e) {
            call.resolve();
        }
    }
}
