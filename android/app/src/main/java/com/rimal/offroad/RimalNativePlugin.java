package com.rimal.offroad;

import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.IntentFilter;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.speech.tts.TextToSpeech;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.security.MessageDigest;
import java.util.Locale;

/** Small native helpers for Rimal: in-app updates, opening files (the manual) and voice guidance. */
@CapacitorPlugin(name = "RimalNative")
public class RimalNativePlugin extends Plugin {
    private TextToSpeech tts;
    private boolean ttsReady = false;

    private File toFile(String path) {
        if (path.startsWith("file://")) path = Uri.parse(path).getPath();
        return new File(path);
    }

    /** Android 13+: ask once to show notifications, so the "Rimal is using your location" notice is visible. */
    @PluginMethod
    public void askNotifications(PluginCall call) {
        boolean granted = true;
        if (Build.VERSION.SDK_INT >= 33) {
            String perm = "android.permission.POST_NOTIFICATIONS";
            granted = ContextCompat.checkSelfPermission(getContext(), perm) == PackageManager.PERMISSION_GRANTED;
            if (!granted && getActivity() != null) ActivityCompat.requestPermissions(getActivity(), new String[] { perm }, 4711);
        }
        JSObject r = new JSObject(); r.put("granted", granted); call.resolve(r);
    }

    @PluginMethod
    public void appInfo(PluginCall call) {
        JSObject r = new JSObject();
        try {
            PackageManager pm = getContext().getPackageManager();
            PackageInfo pi = Build.VERSION.SDK_INT >= 28
                ? pm.getPackageInfo(getContext().getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES)
                : pm.getPackageInfo(getContext().getPackageName(), PackageManager.GET_SIGNATURES);
            r.put("versionName", pi.versionName);
            r.put("versionCode", Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode);
            Signature[] sigs = Build.VERSION.SDK_INT >= 28 ? pi.signingInfo.getApkContentsSigners() : pi.signatures;
            if (sigs != null && sigs.length > 0) {
                byte[] d = MessageDigest.getInstance("SHA-256").digest(sigs[0].toByteArray());
                StringBuilder sb = new StringBuilder();
                for (byte b : d) sb.append(String.format("%02x", b));
                r.put("certSha256", sb.toString());
            }
            r.put("canInstall", Build.VERSION.SDK_INT < 26 || pm.canRequestPackageInstalls());
        } catch (Exception e) {
            r.put("error", e.getMessage());
        }
        call.resolve(r);
    }

    @PluginMethod
    public void installApk(PluginCall call) {
        String path = call.getString("path");
        if (path == null) { call.reject("path required"); return; }
        if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
            Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
            s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(s);
            JSObject r = new JSObject(); r.put("needsPermission", true); call.resolve(r); return;
        }
        openWith(call, toFile(path), "application/vnd.android.package-archive");
    }

    @PluginMethod
    public void openFile(PluginCall call) {
        String path = call.getString("path");
        if (path == null) { call.reject("path required"); return; }
        openWith(call, toFile(path), call.getString("mime", "application/pdf"));
    }

    private void openWith(PluginCall call, File f, String mime) {
        try {
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, mime);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("No app on this device can open " + mime);
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    @PluginMethod
    public void speak(PluginCall call) {
        String text = call.getString("text", "");
        String lang = call.getString("lang", "en");
        float rate = call.getFloat("rate", 1.0f);
        Runnable go = () -> {
            int ok = tts.setLanguage(lang.startsWith("ar") ? new Locale("ar") : Locale.US);
            tts.setSpeechRate(rate);
            tts.speak(text, TextToSpeech.QUEUE_ADD, null, "rimal-" + System.currentTimeMillis());
            JSObject r = new JSObject(); r.put("languageOk", ok >= 0); call.resolve(r);
        };
        if (tts != null && ttsReady) { go.run(); return; }
        tts = new TextToSpeech(getContext(), status -> {
            ttsReady = status == TextToSpeech.SUCCESS;
            if (ttsReady) go.run(); else call.reject("No text-to-speech engine on this device");
        });
    }

    @PluginMethod
    public void stopSpeaking(PluginCall call) {
        if (tts != null) tts.stop();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        if (tts != null) tts.shutdown();
    }

    /* ---------- USB GPS receiver (CDC-ACM, e.g. u-blox "VK-162" G-Mouse) ----------
       Reads NMEA sentences and passes each line to JavaScript as a "usbGpsLine" event. */
    private static final String USB_PERMISSION = "com.rimal.offroad.USB_PERMISSION";
    private volatile boolean usbRun = false;
    private Thread usbThread;
    private UsbDeviceConnection usbConn;

    private UsbDevice findGps(UsbManager um) {
        for (UsbDevice d : um.getDeviceList().values()) {
            for (int i = 0; i < d.getInterfaceCount(); i++) {
                int c = d.getInterface(i).getInterfaceClass();
                if (c == UsbConstants.USB_CLASS_CDC_DATA || c == UsbConstants.USB_CLASS_COMM) return d;
            }
        }
        return null;
    }

    @PluginMethod
    public void usbGpsStatus(PluginCall call) {
        UsbManager um = (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
        UsbDevice d = um == null ? null : findGps(um);
        JSObject r = new JSObject();
        r.put("found", d != null);
        r.put("running", usbRun);
        if (d != null) { r.put("name", d.getProductName() == null ? d.getDeviceName() : d.getProductName()); r.put("permission", um.hasPermission(d)); }
        call.resolve(r);
    }

    @PluginMethod
    public void usbGpsStart(PluginCall call) {
        final int baud = call.getInt("baud", 9600);
        UsbManager um = (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
        UsbDevice d = um == null ? null : findGps(um);
        if (d == null) { call.reject("No USB GPS receiver found. Plug it in and try again."); return; }
        if (!um.hasPermission(d)) {
            int flags = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;
            Intent pi = new Intent(USB_PERMISSION); pi.setPackage(getContext().getPackageName());
            BroadcastReceiver rx = new BroadcastReceiver() {
                @Override public void onReceive(Context ctx, Intent it) {
                    try { getContext().unregisterReceiver(this); } catch (Exception ignored) {}
                    if (it.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)) openUsb(um, d, baud, call);
                    else call.reject("USB permission was not given");
                }
            };
            IntentFilter f = new IntentFilter(USB_PERMISSION);
            if (Build.VERSION.SDK_INT >= 33) getContext().registerReceiver(rx, f, Context.RECEIVER_NOT_EXPORTED); else getContext().registerReceiver(rx, f);
            um.requestPermission(d, PendingIntent.getBroadcast(getContext(), 0, pi, flags));
            return;
        }
        openUsb(um, d, baud, call);
    }

    private void openUsb(UsbManager um, UsbDevice d, int baud, PluginCall call) {
        stopUsb();
        UsbInterface comm = null, data = null;
        for (int i = 0; i < d.getInterfaceCount(); i++) {
            UsbInterface it = d.getInterface(i);
            if (it.getInterfaceClass() == UsbConstants.USB_CLASS_COMM && comm == null) comm = it;
            if (it.getInterfaceClass() == UsbConstants.USB_CLASS_CDC_DATA && data == null) data = it;
        }
        if (data == null) data = comm;
        UsbEndpoint in = null;
        for (int e = 0; data != null && e < data.getEndpointCount(); e++) {
            UsbEndpoint ep = data.getEndpoint(e);
            if (ep.getDirection() == UsbConstants.USB_DIR_IN && ep.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK) in = ep;
        }
        if (in == null) { call.reject("This USB device is not a supported GPS receiver"); return; }
        UsbDeviceConnection c = um.openDevice(d);
        if (c == null) { call.reject("Could not open the USB GPS receiver"); return; }
        if (comm != null) c.claimInterface(comm, true);
        c.claimInterface(data, true);
        if (comm != null) {
            byte[] lc = { (byte) (baud & 0xff), (byte) ((baud >> 8) & 0xff), (byte) ((baud >> 16) & 0xff), (byte) ((baud >> 24) & 0xff), 0, 0, 8 };
            c.controlTransfer(0x21, 0x20, 0, comm.getId(), lc, lc.length, 1000); // SET_LINE_CODING
            c.controlTransfer(0x21, 0x22, 0x03, comm.getId(), null, 0, 1000);   // SET_CONTROL_LINE_STATE (DTR+RTS)
        }
        usbConn = c; usbRun = true;
        final UsbEndpoint ep = in;
        usbThread = new Thread(() -> {
            byte[] buf = new byte[1024]; StringBuilder line = new StringBuilder();
            while (usbRun) {
                int n = usbConn.bulkTransfer(ep, buf, buf.length, 1500);
                if (n < 0) continue;
                for (int k = 0; k < n; k++) {
                    char ch = (char) (buf[k] & 0xff);
                    if (ch == '\n') { String l = line.toString().trim(); line.setLength(0); if (l.startsWith("$")) { JSObject ev = new JSObject(); ev.put("line", l); notifyListeners("usbGpsLine", ev); } }
                    else if (line.length() < 200) line.append(ch);
                }
            }
        }, "RimalUsbGps");
        usbThread.start();
        JSObject r = new JSObject(); r.put("name", d.getProductName() == null ? d.getDeviceName() : d.getProductName()); call.resolve(r);
    }

    private void stopUsb() {
        usbRun = false;
        if (usbThread != null) { try { usbThread.join(2000); } catch (InterruptedException ignored) {} usbThread = null; }
        if (usbConn != null) { usbConn.close(); usbConn = null; }
    }

    @PluginMethod
    public void usbGpsStop(PluginCall call) { stopUsb(); call.resolve(); }

    /* ---------- Android Auto bridge ---------- */
    @PluginMethod
    public void carStatus(PluginCall call) {
        java.io.File d = new java.io.File(getContext().getFilesDir(), "car");
        java.io.File m = new java.io.File(d, "ksa-map.pmtiles");
        JSObject r = new JSObject();
        r.put("connected", com.rimal.offroad.car.CarState.carConnected);
        r.put("mapBytes", m.exists() ? m.length() : 0);
        r.put("dir", d.getAbsolutePath());
        call.resolve(r);
    }

    @PluginMethod
    public void carUpdate(PluginCall call) {
        try { com.rimal.offroad.car.CarState.set(new org.json.JSONObject(call.getString("json", "{}"))); call.resolve(); }
        catch (Exception e) { call.reject(e.getMessage()); }
    }

    /** Store the map style for the car screen (written by the phone app, read by CarMapRenderer). */
    @PluginMethod
    public void carSetStyle(PluginCall call) {
        try {
            java.io.File d = new java.io.File(getContext().getFilesDir(), "car"); d.mkdirs();
            try (java.io.FileOutputStream o = new java.io.FileOutputStream(new java.io.File(d, "style.json"))) { o.write(call.getString("json", "{}").getBytes("UTF-8")); }
            new Thread(() -> com.rimal.offroad.car.CarMapRenderer.prepareAssetsPublic(getContext())).start();
            org.json.JSONObject s = new org.json.JSONObject(com.rimal.offroad.car.CarState.get().toString()); s.put("styleChanged", true);
            com.rimal.offroad.car.CarState.set(s);
            call.resolve();
        } catch (Exception e) { call.reject(e.getMessage()); }
    }

    /** Move a downloaded street-map file into the car folder (no second download). */
    @PluginMethod
    public void carAdoptMap(PluginCall call) {
        try {
            String path = call.getString("path", "");
            java.io.File src = new java.io.File(android.net.Uri.parse(path).getPath());
            java.io.File d = new java.io.File(getContext().getFilesDir(), "car"); d.mkdirs();
            java.io.File dst = new java.io.File(d, "ksa-map.pmtiles");
            if (dst.exists()) dst.delete();
            if (!src.renameTo(dst)) {
                try (java.io.InputStream in = new java.io.FileInputStream(src); java.io.OutputStream out = new java.io.FileOutputStream(dst)) { byte[] b = new byte[1 << 20]; int n; while ((n = in.read(b)) > 0) out.write(b, 0, n); }
                src.delete();
            }
            JSObject r = new JSObject(); r.put("bytes", dst.length()); call.resolve(r);
        } catch (Exception e) { call.reject(e.getMessage()); }
    }

    @PluginMethod
    public void carRemoveMap(PluginCall call) {
        java.io.File m = new java.io.File(new java.io.File(getContext().getFilesDir(), "car"), "ksa-map.pmtiles");
        boolean ok = !m.exists() || m.delete();
        JSObject r = new JSObject(); r.put("removed", ok); call.resolve(r);
    }

    /** Self-test for the Android Auto map: draw it into an off-screen image and save a PNG. */
    @PluginMethod
    public void carRenderTest(PluginCall call) {
        final int w = call.getInt("w", 800), h = call.getInt("h", 480);
        final double lon = call.getDouble("lon", 46.68), lat = call.getDouble("lat", 24.71);
        final boolean q = call.getBoolean("qibla", false);
        getActivity().runOnUiThread(() -> {
            try {
                android.media.ImageReader ir = android.media.ImageReader.newInstance(w, h, android.graphics.PixelFormat.RGBA_8888, 2);
                android.location.Location at = new android.location.Location("test"); at.setLongitude(lon); at.setLatitude(lat); at.setBearing(30); at.setSpeed(10);
                com.rimal.offroad.car.CarMapRenderer r = new com.rimal.offroad.car.CarMapRenderer(getContext(), at);
                r.attach(ir.getSurface(), w, h, 160);
                if (q) r.setQibla(true);
                new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                    JSObject out = new JSObject();
                    try {
                        r.recenter();
                        final android.os.Handler hd = new android.os.Handler(android.os.Looper.getMainLooper());
                        final long t0 = System.currentTimeMillis();
                        final int idle0 = r.idleCount;
                        hd.postDelayed(new Runnable() { @Override public void run() {
                            // Wait until the map has finished drawing (idle again after recentring), at most 40 s.
                            if (r.idleCount <= idle0 && System.currentTimeMillis() - t0 < 40000) { hd.postDelayed(this, 500); return; }
                            try {
                                out.put("waitMs", System.currentTimeMillis() - t0);
                                android.media.Image img = ir.acquireLatestImage();
                                out.put("info", r.styleInfo());
                                if (img != null) {
                                    android.media.Image.Plane pl = img.getPlanes()[0];
                                    int stride = pl.getRowStride() / 4;
                                    android.graphics.Bitmap bm = android.graphics.Bitmap.createBitmap(stride, h, android.graphics.Bitmap.Config.ARGB_8888);
                                    bm.copyPixelsFromBuffer(pl.getBuffer());
                                    img.close();
                                    java.io.File f = new java.io.File(getContext().getCacheDir(), "car-test.png");
                                    try (java.io.FileOutputStream o = new java.io.FileOutputStream(f)) { android.graphics.Bitmap.createBitmap(bm, 0, 0, w, h).compress(android.graphics.Bitmap.CompressFormat.PNG, 100, o); }
                                    out.put("path", f.getAbsolutePath());
                                }
                            } catch (Exception e) { out.put("error", e.toString()); }
                            r.release(); ir.close();
                            call.resolve(out);
                        } }, 1500);
                    } catch (Exception e) { call.reject(e.toString()); }
                }, 6000);
            } catch (Exception e) { call.reject(e.toString()); }
        });
    }
}
