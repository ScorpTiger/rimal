package com.rimal.offroad.car;

import android.Manifest;
import android.app.Presentation;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Looper;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import androidx.annotation.NonNull;
import androidx.car.app.AppManager;
import androidx.car.app.CarContext;
import androidx.car.app.SurfaceCallback;
import androidx.car.app.SurfaceContainer;
import androidx.core.content.ContextCompat;
import org.json.JSONArray;
import org.json.JSONObject;
import org.maplibre.android.MapLibre;
import org.maplibre.android.camera.CameraPosition;
import org.maplibre.android.camera.CameraUpdateFactory;
import org.maplibre.android.geometry.LatLng;
import org.maplibre.android.maps.MapLibreMap;
import org.maplibre.android.maps.MapLibreMapOptions;
import org.maplibre.android.maps.MapView;
import org.maplibre.android.maps.Style;
import org.maplibre.android.style.layers.CircleLayer;
import org.maplibre.android.style.layers.LineLayer;
import org.maplibre.android.style.layers.Property;
import org.maplibre.android.style.layers.PropertyFactory;
import org.maplibre.android.style.layers.SymbolLayer;
import org.maplibre.android.style.sources.GeoJsonSource;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Draws Rimal's offline map on the Android Auto screen: a MapLibre MapView shown on a virtual display
 * that renders into the car's surface. Map data is the street map copy in files/car/ksa-map.pmtiles,
 * the style is written by the phone app (files/car/style.json); route, trip, waypoints and convoy come
 * from CarState. The car's position comes straight from the phone's GPS, so the map works even when the
 * Rimal screen on the phone is closed.
 */
public class CarMapRenderer implements SurfaceCallback, CarState.Listener {
    private static final String TAG = "RimalCar";
    private static final double[] KAABA = { 39.826206, 21.422487 };
    private final Context ctx;
    private final java.util.concurrent.Executor main;
    private VirtualDisplay display;
    private Presentation presentation;
    private MapView mapView;
    private MapLibreMap map;
    private QiblaView qiblaView;
    private boolean follow = true, qibla = false;
    private double zoom = 15;
    private Location last;
    private final Rect visible = new Rect();
    private LocationManager lm;
    public volatile int idleCount = 0;
    public volatile String lastError = "";

    private final LocationListener locListener = new LocationListener() {
        @Override public void onLocationChanged(@NonNull Location l) { last = l; onPosition(); }
        @Override public void onStatusChanged(String p, int s, Bundle e) {}
        @Override public void onProviderEnabled(@NonNull String p) {}
        @Override public void onProviderDisabled(@NonNull String p) {}
    };

    public CarMapRenderer(CarContext c) {
        ctx = c; main = c.getMainExecutor();
        c.getCarService(AppManager.class).setSurfaceCallback(this);
        CarState.add(this);
        startLocation();
    }
    /** Off-car use (self-test): draw into any surface. */
    public CarMapRenderer(Context c, Location at) {
        ctx = c; main = c.getMainExecutor(); last = at;
        CarState.add(this);
    }

    static File carDir(Context c) { File d = new File(c.getFilesDir(), "car"); d.mkdirs(); return d; }

    /** Copy the map fonts and symbols out of the app once, so the native map can read them as files. */
    public static void prepareAssetsPublic(Context c) { prepareAssets(c); }
    static synchronized void prepareAssets(Context c) {
        // Symbols load from asset:// directly. Fonts are copied to plain folder names without spaces
        // ("Noto Sans Regular" -> "NotoSansRegular"), because the native map engine cannot open a
        // font folder whose name has spaces.
        File done = new File(carDir(c), "fonts3.ok");
        if (done.exists()) return;
        try {
            String[] stacks = c.getAssets().list("public/assets/fonts");
            for (String st : stacks == null ? new String[0] : stacks)
                copyAssetDir(c.getAssets(), "public/assets/fonts/" + st, new File(new File(carDir(c), "fonts"), st.replace(" ", "")));
            done.createNewFile();
        } catch (Exception e) { Log.w(TAG, "asset copy failed", e); }
    }
    private static void copyAssetDir(AssetManager am, String from, File to) throws Exception {
        String[] list = am.list(from);
        if (list == null || list.length == 0) {
            to.getParentFile().mkdirs();
            try (InputStream in = am.open(from); OutputStream out = new FileOutputStream(to)) {
                byte[] buf = new byte[65536]; int n; while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
            return;
        }
        to.mkdirs();
        for (String n : list) copyAssetDir(am, from + "/" + n, new File(to, n));
    }

    private String styleJson() {
        File f = new File(carDir(ctx), "style.json");
        File mapFile = new File(carDir(ctx), "ksa-map.pmtiles");
        if (f.exists() && mapFile.exists()) {
            try { return new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8"); } catch (Exception e) { Log.w(TAG, "style read", e); }
        }
        // No street map on this phone yet: a plain background so the route, trip and position still show.
        return "{\"version\":8,\"sources\":{},\"layers\":[{\"id\":\"bg\",\"type\":\"background\",\"paint\":{\"background-color\":\"#2b261f\"}}]}";
    }

    @Override
    public void onSurfaceAvailable(@NonNull SurfaceContainer sc) {
        if (sc.getSurface() == null) return;
        attach(sc.getSurface(), sc.getWidth(), sc.getHeight(), sc.getDpi());
    }
    public void attach(android.view.Surface surface, int w, int h, int dpi) {
        prepareAssets(ctx);
        release();
        DisplayManager dm = ctx.getSystemService(DisplayManager.class);
        display = dm.createVirtualDisplay("RimalCarMap", w, h, dpi, surface, DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY);
        presentation = new Presentation(ctx, display.getDisplay());
        MapLibre.getInstance(presentation.getContext());
        mapView = new MapView(presentation.getContext(), new MapLibreMapOptions().textureMode(false).attributionEnabled(false).logoEnabled(false).compassEnabled(false));
        qiblaView = new QiblaView(presentation.getContext());
        qiblaView.setVisibility(qibla ? View.VISIBLE : View.GONE);
        FrameLayout root = new FrameLayout(presentation.getContext());
        root.addView(mapView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(qiblaView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        presentation.setContentView(root);
        presentation.show();
        mapView.onCreate(null); mapView.onStart(); mapView.onResume();
        mapView.addOnDidBecomeIdleListener(() -> idleCount++);
        mapView.addOnDidFailLoadingMapListener((msg) -> { lastError = msg; Log.w(TAG, "map failed: " + msg); });
        mapView.getMapAsync(m -> {
            map = m;
            m.getUiSettings().setAllGesturesEnabled(false);
            loadStyle();
        });
    }

    private void loadStyle() {
        if (map == null) return;
        map.setStyle(new Style.Builder().fromJson(styleJson()), style -> {
            style.addSource(new GeoJsonSource("rm-route"));
            style.addSource(new GeoJsonSource("rm-track"));
            style.addSource(new GeoJsonSource("rm-qibla"));
            style.addSource(new GeoJsonSource("rm-pts"));
            style.addSource(new GeoJsonSource("rm-me"));
            style.addLayer(new LineLayer("rm-route", "rm-route").withProperties(PropertyFactory.lineColor("#ff00d4"), PropertyFactory.lineWidth(9f), PropertyFactory.lineOpacity(0.8f), PropertyFactory.lineCap(Property.LINE_CAP_ROUND), PropertyFactory.lineJoin(Property.LINE_JOIN_ROUND)));
            style.addLayer(new LineLayer("rm-track", "rm-track").withProperties(PropertyFactory.lineColor("#e5000b"), PropertyFactory.lineWidth(5f), PropertyFactory.lineCap(Property.LINE_CAP_ROUND)));
            style.addLayer(new LineLayer("rm-qibla", "rm-qibla").withProperties(PropertyFactory.lineColor("#1fbf6a"), PropertyFactory.lineWidth(5f), PropertyFactory.lineDasharray(new Float[] { 3f, 2f })));
            style.addLayer(new CircleLayer("rm-pts", "rm-pts").withProperties(PropertyFactory.circleRadius(9f), PropertyFactory.circleColor(org.maplibre.android.style.expressions.Expression.get("color")), PropertyFactory.circleStrokeColor("#ffffff"), PropertyFactory.circleStrokeWidth(3f)));
            style.addLayer(new SymbolLayer("rm-pts-label", "rm-pts").withProperties(PropertyFactory.textField(org.maplibre.android.style.expressions.Expression.get("name")), PropertyFactory.textFont(new String[] { "NotoSansMedium" }), PropertyFactory.textSize(16f), PropertyFactory.textOffset(new Float[] { 0f, 1.4f }), PropertyFactory.textAnchor(Property.TEXT_ANCHOR_TOP), PropertyFactory.textColor("#ffffff"), PropertyFactory.textHaloColor("#000000"), PropertyFactory.textHaloWidth(2f), PropertyFactory.textAllowOverlap(true)));
            style.addLayer(new CircleLayer("rm-me-halo", "rm-me").withProperties(PropertyFactory.circleRadius(20f), PropertyFactory.circleColor("#1e88ff"), PropertyFactory.circleOpacity(0.25f)));
            style.addLayer(new CircleLayer("rm-me", "rm-me").withProperties(PropertyFactory.circleRadius(10f), PropertyFactory.circleColor("#1e88ff"), PropertyFactory.circleStrokeColor("#ffffff"), PropertyFactory.circleStrokeWidth(4f)));
            onCarState(CarState.get());
            onPosition();
            if (qibla) updateQibla();
        });
    }

    @Override public void onVisibleAreaChanged(@NonNull Rect r) {
        visible.set(r);
        if (map != null && mapView != null) map.setPadding(r.left, r.top, mapView.getWidth() - r.right, mapView.getHeight() - r.bottom);
        if (qiblaView != null) qiblaView.setArea(r);
    }
    @Override public void onStableAreaChanged(@NonNull Rect r) {}
    @Override public void onSurfaceDestroyed(@NonNull SurfaceContainer sc) { release(); }
    @Override public void onScroll(float dx, float dy) {
        if (map == null) return;
        follow = false;
        map.scrollBy(-dx, -dy);
    }
    @Override public void onScale(float fx, float fy, float factor) {
        if (map == null) return;
        zoom = Math.max(4, Math.min(19, map.getCameraPosition().zoom + Math.log(factor) / Math.log(2)));
        map.moveCamera(CameraUpdateFactory.zoomTo(zoom));
    }

    public void zoomBy(int d) {
        zoom = Math.max(4, Math.min(19, (map != null ? map.getCameraPosition().zoom : zoom) + d));
        if (map != null) map.animateCamera(CameraUpdateFactory.zoomTo(zoom), 300);
    }
    public void recenter() { follow = true; onPosition(); }

    public void setQibla(boolean on) { if (on != qibla) toggleQibla(); }
    public String styleInfo() { return (map == null ? "no map" : map.getStyle() == null ? "style loading" : "style ok, layers=" + map.getStyle().getLayers().size() + ", labels=" + labelCount() + ", font=" + new File(carDir(ctx), "fonts/NotoSansRegular/0-255.pbf").length() + ", zoom=" + map.getCameraPosition().zoom + ", loaded=" + map.getStyle().isFullyLoaded()) + ", idle=" + idleCount + (lastError.isEmpty() ? "" : ", error=" + lastError); }
    private int labelCount() {
        try {
            java.util.List<String> ids = new java.util.ArrayList<>();
            for (org.maplibre.android.style.layers.Layer l : map.getStyle().getLayers()) if (l instanceof SymbolLayer) ids.add(l.getId());
            return map.queryRenderedFeatures(new android.graphics.RectF(0, 0, mapView.getWidth(), mapView.getHeight()), ids.toArray(new String[0])).size();
        } catch (Exception e) { return -1; }
    }
    public boolean toggleQibla() {
        qibla = !qibla;
        if (qiblaView != null) main.execute(() -> { qiblaView.setVisibility(qibla ? View.VISIBLE : View.GONE); updateQibla(); });
        onCarState(CarState.get());
        return qibla;
    }
    private double qiblaBearing() {
        if (last == null) return Double.NaN;
        double p1 = Math.toRadians(last.getLatitude()), p2 = Math.toRadians(KAABA[1]), dl = Math.toRadians(KAABA[0] - last.getLongitude());
        double y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
        return (Math.toDegrees(Math.atan2(y, x)) + 360) % 360;
    }
    public String qiblaText() {
        double q = qiblaBearing();
        if (Double.isNaN(q)) return "Qibla: waiting for GPS";
        if (last != null && last.hasBearing() && last.getSpeed() > 2) {
            double rel = ((q - last.getBearing()) % 360 + 360) % 360; double off = rel > 180 ? rel - 360 : rel;
            return "Qibla " + Math.round(Math.abs(off)) + "° " + (off >= 0 ? "to your right" : "to your left");
        }
        return "Qibla " + Math.round(q) + "° from north";
    }
    private void updateQibla() {
        if (qiblaView == null) return;
        double q = qiblaBearing();
        float head = last != null && last.hasBearing() && last.getSpeed() > 2 ? last.getBearing() : (map != null ? (float) map.getCameraPosition().bearing : 0f);
        qiblaView.set(Double.isNaN(q) ? Float.NaN : (float) (((q - head) % 360 + 360) % 360));
        if (map != null && map.getStyle() != null && last != null) {
            GeoJsonSource s = map.getStyle().getSourceAs("rm-qibla");
            if (s != null) s.setGeoJson(qibla ? "{\"type\":\"LineString\",\"coordinates\":[[" + last.getLongitude() + "," + last.getLatitude() + "],[" + KAABA[0] + "," + KAABA[1] + "]]}" : "{\"type\":\"FeatureCollection\",\"features\":[]}");
        }
    }

    private void startLocation() {
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) return;
        lm = ctx.getSystemService(LocationManager.class);
        try {
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000, 0, locListener, Looper.getMainLooper());
            Location l = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            if (l != null) last = l;
        } catch (Exception e) { Log.w(TAG, "location", e); }
    }

    private void onPosition() {
        if (map == null || last == null || map.getStyle() == null) return;
        GeoJsonSource me = map.getStyle().getSourceAs("rm-me");
        if (me != null) me.setGeoJson("{\"type\":\"Point\",\"coordinates\":[" + last.getLongitude() + "," + last.getLatitude() + "]}");
        if (follow) {
            CameraPosition.Builder cp = new CameraPosition.Builder().target(new LatLng(last.getLatitude(), last.getLongitude())).zoom(map.getCameraPosition().zoom > 0 ? map.getCameraPosition().zoom : zoom).tilt(45);
            if (last.hasBearing() && last.getSpeed() > 2) cp.bearing(last.getBearing());
            map.easeCamera(CameraUpdateFactory.newCameraPosition(cp.build()), 900);
        }
        if (qibla) updateQibla();
    }

    @Override public void onCarState(JSONObject s) {
        if (map == null) return;
        main.execute(() -> {
            if (map == null || map.getStyle() == null) return;
            try {
                if (s.optBoolean("styleChanged")) { loadStyle(); return; }
                setLine("rm-route", s.optJSONArray("route"));
                setLine("rm-track", s.optJSONArray("track"));
                JSONArray feats = new JSONArray();
                JSONArray w = s.optJSONArray("points");
                for (int i = 0; w != null && i < w.length(); i++) {
                    JSONObject p = w.getJSONObject(i);
                    feats.put(new JSONObject().put("type", "Feature")
                        .put("properties", new JSONObject().put("name", p.optString("name")).put("color", p.optString("color", "#e8a33d")))
                        .put("geometry", new JSONObject().put("type", "Point").put("coordinates", new JSONArray().put(p.getDouble("lon")).put(p.getDouble("lat")))));
                }
                GeoJsonSource pts = map.getStyle().getSourceAs("rm-pts");
                if (pts != null) pts.setGeoJson(new JSONObject().put("type", "FeatureCollection").put("features", feats).toString());
                if (qibla) updateQibla();
            } catch (Exception e) { Log.w(TAG, "car state", e); }
        });
    }
    private void setLine(String id, JSONArray coords) throws Exception {
        GeoJsonSource src = map.getStyle().getSourceAs(id);
        if (src == null) return;
        if (coords == null || coords.length() < 2) { src.setGeoJson("{\"type\":\"FeatureCollection\",\"features\":[]}"); return; }
        src.setGeoJson(new JSONObject().put("type", "LineString").put("coordinates", coords).toString());
    }

    public void release() {
        if (mapView != null) { try { mapView.onPause(); mapView.onStop(); mapView.onDestroy(); } catch (Exception ignored) {} }
        mapView = null; map = null;
        if (presentation != null) { try { presentation.dismiss(); } catch (Exception ignored) {} presentation = null; }
        if (display != null) { display.release(); display = null; }
    }

    /** A 3D-looking arrow at the car pointing to the qibla, drawn over the map. */
    static class QiblaView extends View {
        private float rel = Float.NaN;
        private final Rect area = new Rect();
        private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG), dark = new Paint(Paint.ANTI_ALIAS_FLAG), text = new Paint(Paint.ANTI_ALIAS_FLAG), ring = new Paint(Paint.ANTI_ALIAS_FLAG);
        QiblaView(Context c) {
            super(c);
            fill.setColor(Color.parseColor("#1fbf6a")); dark.setColor(Color.parseColor("#0d6b3a"));
            ring.setColor(Color.argb(150, 255, 255, 255)); ring.setStyle(Paint.Style.STROKE); ring.setStrokeWidth(5);
            text.setColor(Color.WHITE); text.setTextSize(42); text.setFakeBoldText(true); text.setShadowLayer(6, 0, 0, Color.BLACK); text.setTextAlign(Paint.Align.CENTER);
        }
        void set(float r) { rel = r; invalidate(); }
        void setArea(Rect r) { area.set(r); invalidate(); }
        @Override protected void onDraw(@NonNull Canvas c) {
            Rect a = area.isEmpty() ? new Rect(0, 0, getWidth(), getHeight()) : area;
            float cx = a.centerX(), cy = a.centerY(), R = Math.min(a.width(), a.height()) * 0.32f;
            // Ground ellipse (the tilted disc around the car).
            c.drawOval(cx - R, cy - R * 0.45f, cx + R, cy + R * 0.45f, ring);
            if (Float.isNaN(rel)) { c.drawText("Qibla: waiting for GPS", cx, cy - R * 0.6f, text); return; }
            double t = Math.toRadians(rel);
            float tipX = cx + (float) Math.sin(t) * R, tipY = cy - (float) Math.cos(t) * R * 0.45f;
            float px = (float) Math.cos(t) * 18, py = (float) Math.sin(t) * 8;
            // Extruded shaft: darker side face, then the lit top face.
            Path side = new Path(); side.moveTo(cx - px, cy - py + 14); side.lineTo(tipX - px, tipY - py + 14); side.lineTo(tipX + px, tipY + py + 14); side.lineTo(cx + px, cy + py + 14); side.close();
            c.drawPath(side, dark);
            Path top = new Path(); top.moveTo(cx - px, cy - py); top.lineTo(tipX - px, tipY - py); top.lineTo(tipX + px, tipY + py); top.lineTo(cx + px, cy + py); top.close();
            c.drawPath(top, fill);
            float hx = (float) Math.sin(t) * 46, hy = -(float) Math.cos(t) * 46 * 0.45f;
            Path head = new Path(); head.moveTo(tipX + hx, tipY + hy); head.lineTo(tipX - px * 2.6f, tipY - py * 2.6f); head.lineTo(tipX + px * 2.6f, tipY + py * 2.6f); head.close();
            c.drawPath(head, fill);
            float off = rel > 180 ? rel - 360 : rel;
            c.drawText("QIBLA " + Math.round(Math.abs(off)) + "° " + (Math.abs(off) <= 3 ? "AHEAD" : off > 0 ? "RIGHT" : "LEFT"), cx, a.top + 60, text);
        }
    }
}
