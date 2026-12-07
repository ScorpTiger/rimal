package com.rimal.offroad.car;

import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

/** Shared between the phone app (RimalNativePlugin.carUpdate) and the Android Auto screen. */
public final class CarState {
    public interface Listener { void onCarState(JSONObject s); }
    private static volatile JSONObject state = new JSONObject();
    private static final List<Listener> listeners = new ArrayList<>();
    public static volatile boolean carConnected = false;
    public static volatile long lastUpdate = 0;

    private CarState() {}
    public static JSONObject get() { return state; }
    public static void set(JSONObject s) {
        state = s; lastUpdate = System.currentTimeMillis();
        List<Listener> copy;
        synchronized (listeners) { copy = new ArrayList<>(listeners); }
        for (Listener l : copy) { try { l.onCarState(s); } catch (Exception ignored) {} }
    }
    public static void add(Listener l) { synchronized (listeners) { listeners.add(l); } }
    public static void remove(Listener l) { synchronized (listeners) { listeners.remove(l); } }
}
